/*
 * Host-only U16-C peer-identity helper daemon.
 *
 * Accepts Worker-container connections on the container-facing broker socket,
 * captures the kernel's SO_PEERCRED credentials at accept time, and relays the
 * connection to the broker's private internal socket together with a fixed
 * header carrying those kernel credentials and a per-run secret. The broker
 * trusts peer credentials only from this channel.
 *
 * - One request per connection; no file-descriptor passing (no SCM_RIGHTS).
 * - The helper is never mounted into a Worker container and its internal
 *   socket and secret file live outside both container-visible mounts.
 *
 * usage: dsh-peer-helper <listen-socket> <internal-socket> <secret-file>
 *
 * exit codes: 2 usage, 3 setup failure, 0 normal stop (SIGTERM/SIGINT).
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define BUFFER_SIZE 65536
#define CONNECTION_TIMEOUT_MS 300000

static volatile sig_atomic_t stopping = 0;
static int listen_fd = -1;

/*
 * What /proc says about one peer, read at accept() in the same tick the kernel attached the credentials. The broker
 * cannot read this itself: it sees the connection only after the helper relayed it, and a client that writes its
 * request and exits is already gone by then. `starttime` identifies the process instance (so a reused pid cannot be
 * substituted), and `cgroup` is the text the broker matches against the attested container.
 */
typedef struct {
  long starttime;      /* field 22 of /proc/<pid>/stat, or -1 */
  char cgroup[2048];   /* the cgroup text, empty when it could not be read */
  const char *error;   /* NULL when everything was read, else the stage and errno that failed */
} peer_attestation;

/* Reads the peer's /proc entries. Must be called immediately after accept(), before any other work. */
static void read_peer_attestation(long pid, peer_attestation *out) {
  char path[64], text[sizeof(out->cgroup)];
  out->starttime = -1;
  out->cgroup[0] = '\0';
  out->error = NULL;
  if (pid <= 0) {
    out->error = "stat:not_positive";
    return;
  }
  snprintf(path, sizeof(path), "/proc/%ld/stat", pid);
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    out->error = errno == ENOENT ? "stat:ENOENT" : errno == ESRCH ? "stat:ESRCH" : errno == EACCES ? "stat:EACCES" : "stat:EOTHER";
    return;
  }
  ssize_t used = read(fd, text, sizeof(text) - 1);
  int read_errno = errno;
  close(fd);
  if (used <= 0) {
    out->error = used < 0 ? (read_errno == ENOENT ? "stat:ENOENT" : read_errno == EACCES ? "stat:EACCES" : "stat:EOTHER") : "stat:EEMPTY";
    return;
  }
  text[used] = '\0';
  /* The command name may contain spaces and parentheses: the fields after the last ')' are fixed, and starttime is
   * field 22 overall, i.e. the 20th of that tail. */
  char *close_paren = strrchr(text, ')');
  if (close_paren == NULL) {
    out->error = "stat:EFORMAT";
    return;
  }
  char *cursor = close_paren + 1;
  for (int field = 1; field <= 20 && cursor != NULL; field++) {
    while (*cursor == ' ') cursor++;
    char *field_end = cursor;
    while (*field_end != '\0' && *field_end != ' ') field_end++;
    char saved = *field_end;
    *field_end = '\0';
    if (field == 20) out->starttime = strtol(cursor, NULL, 10);
    *field_end = saved;
    cursor = saved == '\0' ? NULL : field_end + 1;
  }
  if (out->starttime <= 0) {
    out->error = "stat:EFORMAT";
    return;
  }
  snprintf(path, sizeof(path), "/proc/%ld/cgroup", pid);
  fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    out->error = errno == ENOENT ? "cgroup:ENOENT" : errno == ESRCH ? "cgroup:ESRCH" : errno == EACCES ? "cgroup:EACCES" : "cgroup:EOTHER";
    return;
  }
  ssize_t cgroup_used = read(fd, out->cgroup, sizeof(out->cgroup) - 1);
  read_errno = errno;
  close(fd);
  if (cgroup_used <= 0) {
    out->cgroup[0] = '\0';
    out->error = cgroup_used < 0 ? (read_errno == ENOENT ? "cgroup:ENOENT" : "cgroup:EACCES" ? "cgroup:EACCES" : "cgroup:EOTHER") : "cgroup:EEMPTY";
    return;
  }
  /* The text is carried inside one header line, so its newlines (one per hierarchy) are dropped: every path stays
   * intact for the broker's segment match, which a substituting separator would break at the end of the line. */
  size_t kept = 0;
  for (ssize_t index = 0; index < cgroup_used; index++)
    if (out->cgroup[index] != '\n') out->cgroup[kept++] = out->cgroup[index];
  out->cgroup[kept] = '\0';
  if (kept == 0) {
    out->error = "cgroup:EEMPTY";
    return;
  }
}

/* The attestation as it travels in the helper header: present, or the reason it could not be read. */
static void attestation_field(const peer_attestation *attestation, char *field, size_t size) {
  if (attestation->error != NULL) {
    snprintf(field, size, "unavailable:%s", attestation->error);
    return;
  }
  snprintf(field, size, "starttime:%ld;cgroup:%s", attestation->starttime, attestation->cgroup);
}

/*
 * Measurement only (DSH_BROKER_PEER_DIAGNOSTIC=1): print the attestation the broker will decide on. Silent unless the
 * variable is set; it changes no decision.
 */
static void report_attestation(long pid, const peer_attestation *attestation) {
  if (getenv("DSH_BROKER_PEER_DIAGNOSTIC") == NULL) return;
  fprintf(stderr, "dsh-peer-helper attest pid=%ld %s\n", pid,
          attestation->error != NULL ? attestation->error : attestation->cgroup);
}

static void on_signal(int number) {
  (void)number;
  stopping = 1;
  if (listen_fd >= 0) close(listen_fd);
}

static int fail(const char *message) {
  fprintf(stderr, "dsh-peer-helper: %s\n", message);
  return 3;
}

static int write_all(int fd, const char *data, size_t length) {
  size_t written = 0;
  while (written < length) {
    ssize_t result = write(fd, data + written, length - written);
    if (result < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    written += (size_t)result;
  }
  return 0;
}

static int read_secret(const char *path, char *buffer, size_t size) {
  int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return -1;
  struct stat status;
  if (fstat(fd, &status) != 0 || !S_ISREG(status.st_mode) || status.st_uid != geteuid() || (status.st_mode & 0077) != 0) {
    close(fd);
    return -1;
  }
  ssize_t got = read(fd, buffer, size - 1);
  close(fd);
  if (got <= 0) return -1;
  while (got > 0 && (buffer[got - 1] == '\n' || buffer[got - 1] == '\r')) got--;
  if (got < 16) return -1;
  buffer[got] = '\0';
  return (int)got;
}

static long long monotonic_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (long long)now.tv_sec * 1000LL + (long long)now.tv_nsec / 1000000LL;
}

static int connect_unix(const char *path) {
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  struct sockaddr_un address;
  memset(&address, 0, sizeof(address));
  address.sun_family = AF_UNIX;
  if (strlen(path) >= sizeof(address.sun_path)) { close(fd); return -1; }
  strcpy(address.sun_path, path);
  if (connect(fd, (struct sockaddr *)&address, sizeof(address)) != 0) { close(fd); return -1; }
  return fd;
}

/* Relays bytes both ways between the client and the broker until both sides close. */
static void relay(int client_fd, int internal_fd) {
  char c2i[BUFFER_SIZE], i2c[BUFFER_SIZE];
  size_t c2i_len = 0, c2i_off = 0, i2c_len = 0, i2c_off = 0;
  int client_eof = 0, internal_eof = 0, client_shut = 0, internal_shut = 0;
  long long started = monotonic_ms();
  for (;;) {
    /* Compact consumed bytes before sizing the buffers, so a full buffer with a consumed
     * prefix never stops the read side from being polled. */
    if (c2i_off > 0) { memmove(c2i, c2i + c2i_off, c2i_len - c2i_off); c2i_len -= c2i_off; c2i_off = 0; }
    if (i2c_off > 0) { memmove(i2c, i2c + i2c_off, i2c_len - i2c_off); i2c_len -= i2c_off; i2c_off = 0; }
    size_t c2i_pending = c2i_len;
    size_t i2c_pending = i2c_len;
    /* A broker that half-closes after its response has said nothing about the client: the client still has to see
     * that EOF (it reads until then), and anything the client is still sending must still be forwarded. Treating the
     * internal EOF as a client EOF dropped the client's bytes and ended the relay before the client was told, so a
     * client that keeps its write side open -- as the Worker CLI does -- waited until its own timeout. */
    if (client_eof && internal_eof) { c2i_len = c2i_off = 0; c2i_pending = 0; }
    if (client_eof && c2i_pending == 0 && !internal_shut) { shutdown(internal_fd, SHUT_WR); internal_shut = 1; }
    if (internal_eof && i2c_pending == 0 && !client_shut) { shutdown(client_fd, SHUT_WR); client_shut = 1; }
    if (client_eof && internal_eof && c2i_pending == 0 && i2c_pending == 0) break;
    if (stopping || monotonic_ms() - started >= CONNECTION_TIMEOUT_MS) break;

    struct pollfd fds[2];
    memset(fds, 0, sizeof(fds));
    fds[0].fd = client_fd;
    fds[1].fd = internal_fd;
    if (!client_eof && c2i_len < BUFFER_SIZE) fds[0].events |= POLLIN;
    if (i2c_pending > 0) fds[0].events |= POLLOUT;
    if (!internal_eof && i2c_len < BUFFER_SIZE) fds[1].events |= POLLIN;
    if (c2i_pending > 0) fds[1].events |= POLLOUT;
    if (fds[0].events == 0 && fds[1].events == 0) break;

    int ready = poll(fds, 2, 1000);
    if (ready < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (ready == 0) continue;

    if (fds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
      if (c2i_len < BUFFER_SIZE) {
        ssize_t got = read(client_fd, c2i + c2i_len, BUFFER_SIZE - c2i_len);
        if (got > 0) c2i_len += (size_t)got;
        else if (got == 0) client_eof = 1;
        else if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) client_eof = 1;
      }
    }
    if (fds[1].revents & (POLLIN | POLLHUP | POLLERR)) {
      if (i2c_len < BUFFER_SIZE) {
        ssize_t got = read(internal_fd, i2c + i2c_len, BUFFER_SIZE - i2c_len);
        if (got > 0) i2c_len += (size_t)got;
        else if (got == 0) internal_eof = 1;
        else if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) internal_eof = 1;
      }
    }
    if (fds[1].revents & POLLOUT) {
      ssize_t sent = write(internal_fd, c2i + c2i_off, c2i_len - c2i_off);
      if (sent > 0) c2i_off += (size_t)sent;
      else if (sent < 0 && errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) { internal_eof = 1; }
    }
    if (fds[0].revents & POLLOUT) {
      ssize_t sent = write(client_fd, i2c + i2c_off, i2c_len - i2c_off);
      if (sent > 0) i2c_off += (size_t)sent;
      else if (sent < 0 && errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) { client_eof = 1; internal_eof = 1; }
    }
    if (client_eof && !internal_shut && c2i_len == c2i_off) { shutdown(internal_fd, SHUT_WR); internal_shut = 1; }
    if (internal_eof && !client_shut && i2c_len == i2c_off) { shutdown(client_fd, SHUT_WR); client_shut = 1; }
  }
}

int main(int argc, char **argv) {
  if (argc != 4) {
    fprintf(stderr, "usage: dsh-peer-helper <listen-socket> <internal-socket> <secret-file>\n");
    return 2;
  }
  const char *listen_path = argv[1];
  const char *internal_path = argv[2];
  const char *secret_path = argv[3];

  char secret[512];
  if (read_secret(secret_path, secret, sizeof(secret)) < 0) return fail("cannot read the helper secret");

  struct stat existing;
  if (lstat(listen_path, &existing) == 0) {
    if (!S_ISSOCK(existing.st_mode)) return fail("the listen path exists and is not a socket");
    if (unlink(listen_path) != 0) return fail("cannot remove the stale listen socket");
  }

  umask(077);
  struct sockaddr_un address;
  memset(&address, 0, sizeof(address));
  address.sun_family = AF_UNIX;
  if (strlen(listen_path) >= sizeof(address.sun_path)) return fail("the listen socket path is too long");
  /* Bind and listen on a private temporary name, then publish it with rename(). The public
   * socket path therefore appears only after listen() succeeded, so the broker can trust its
   * existence as readiness and a client connecting immediately never sees ECONNREFUSED. */
  if (listen_path[0] != '/') return fail("the listen socket path must be absolute");
  const char *slash = strrchr(listen_path, '/');
  char temp_path[sizeof(address.sun_path)];
  int temp_length = snprintf(temp_path, sizeof(temp_path), "%.*s/.dsh-helper.tmp",
                             (int)(slash - listen_path), listen_path);
  if (temp_length <= 0 || (size_t)temp_length >= sizeof(temp_path)) return fail("the listen socket path is too long");
  if (unlink(temp_path) != 0 && errno != ENOENT) return fail("cannot remove the stale temporary listen socket");

  /* Install the shutdown handlers before publishing the socket. If SIGTERM arrives in the
   * window between rename() and this setup, the default disposition terminates the process
   * without running the final unlink(), leaving the published socket behind. */
  struct sigaction action;
  memset(&action, 0, sizeof(action));
  action.sa_handler = on_signal;
  sigemptyset(&action.sa_mask);
  sigaction(SIGTERM, &action, NULL);
  sigaction(SIGINT, &action, NULL);
  signal(SIGPIPE, SIG_IGN);

  listen_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (listen_fd < 0) return fail("cannot create the listen socket");
  strcpy(address.sun_path, temp_path);
  if (bind(listen_fd, (struct sockaddr *)&address, sizeof(address)) != 0) return fail("cannot bind the listen socket");
  if (chmod(temp_path, 0660) != 0) { unlink(temp_path); return fail("cannot set the listen socket mode"); }
  if (listen(listen_fd, 16) != 0) { unlink(temp_path); return fail("cannot listen on the broker socket"); }
  if (rename(temp_path, listen_path) != 0) { unlink(temp_path); return fail("cannot publish the listen socket"); }

  while (!stopping) {
    int client_fd = accept4(listen_fd, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
    if (client_fd < 0) {
      if (errno == EINTR) continue;
      if (stopping) break;
      continue;
    }
    struct ucred credentials;
    socklen_t credentials_len = sizeof(credentials);
    if (getsockopt(client_fd, SOL_SOCKET, SO_PEERCRED, &credentials, &credentials_len) != 0) {
      close(client_fd);
      continue;
    }
    int internal_fd = connect_unix(internal_path);
    if (internal_fd < 0) {
      close(client_fd);
      continue;
    }
    /* Attest the peer now, in the same tick as accept(): the broker sees the connection only after the relay, and a
     * client that writes its request and exits is gone by then. The result travels in the header below. */
    peer_attestation attestation;
    read_peer_attestation((long)credentials.pid, &attestation);
    report_attestation((long)credentials.pid, &attestation);
    char field[sizeof(attestation.cgroup) + 64], header[sizeof(field) + 1024];
    attestation_field(&attestation, field, sizeof(field));
    int length = snprintf(header, sizeof(header), "DSHBHELPER1 %s %ld %u %u %s\n", secret,
                           (long)credentials.pid, (unsigned)credentials.uid, (unsigned)credentials.gid, field);
    if (length <= 0 || (size_t)length >= sizeof(header) || write_all(internal_fd, header, (size_t)length) != 0) {
      close(internal_fd);
      close(client_fd);
      continue;
    }
    /* The header write above is blocking; the relay itself uses poll() and expects non-blocking fds. */
    int internal_flags = fcntl(internal_fd, F_GETFL, 0);
    if (internal_flags >= 0) fcntl(internal_fd, F_SETFL, internal_flags | O_NONBLOCK);
    relay(client_fd, internal_fd);
    close(internal_fd);
    close(client_fd);
    if (stopping) break;
  }
  if (listen_fd >= 0) close(listen_fd);
  unlink(listen_path);
  return 0;
}
