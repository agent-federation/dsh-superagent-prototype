/*
 * Host-only U16-C Git gate.
 *
 * Runs inside a systemd user scope created by the broker, BEFORE any host Git
 * process starts. It sets RLIMIT_FSIZE, reports its pid and cgroup path over
 * the broker's private control socket, waits for the broker's UNLOCK line
 * (which the broker sends only after verifying the cgroup limits and the
 * process's file-size limit), and then execs the real Git. Any error, EOF or
 * DENY exits without executing Git.
 *
 * usage: dsh-git-gate <control-socket> <git-executable> [git-arg...]
 *
 * exit codes: 2 usage, 10 refused before exec, 11 exec failed.
 */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define FILE_SIZE_LIMIT (256ULL * 1024ULL * 1024ULL)
#define FILE_SIZE_MIN (4096ULL)
#define FILE_SIZE_MAX (1024ULL * 1024ULL * 1024ULL)

static int fail(const char *message) {
  fprintf(stderr, "dsh-git-gate: %s\n", message);
  return 10;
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

/* Reads the cgroup v2 path of this process from /proc/self/cgroup ("0::<path>"). */
static int read_cgroup(char *buffer, size_t size) {
  FILE *file = fopen("/proc/self/cgroup", "r");
  if (file == NULL) return -1;
  char line[2048];
  int found = -1;
  while (fgets(line, sizeof(line), file) != NULL) {
    if (strncmp(line, "0::", 3) != 0) continue;
    char *path = line + 3;
    size_t length = strlen(path);
    while (length > 0 && (path[length - 1] == '\n' || path[length - 1] == '\r')) path[--length] = '\0';
    if (length == 0 || length + 1 > size) break;
    memcpy(buffer, path, length + 1);
    found = 0;
    break;
  }
  fclose(file);
  return found;
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: dsh-git-gate <control-socket> <git-executable> [git-arg...]\n");
    return 2;
  }
  const char *control_path = argv[1];
  const char *git_path = argv[2];

  unsigned long long file_size_limit = FILE_SIZE_LIMIT;
  const char *configured_limit = getenv("DSH_GIT_GATE_FSIZE");
  if (configured_limit != NULL && configured_limit[0] != '\0') {
    char *end = NULL;
    unsigned long long parsed = strtoull(configured_limit, &end, 10);
    if (end == configured_limit || *end != '\0' || parsed < FILE_SIZE_MIN || parsed > FILE_SIZE_MAX) return fail("invalid DSH_GIT_GATE_FSIZE");
    file_size_limit = parsed;
  }
  struct rlimit limit;
  limit.rlim_cur = (rlim_t)file_size_limit;
  limit.rlim_max = (rlim_t)file_size_limit;
  if (setrlimit(RLIMIT_FSIZE, &limit) != 0) return fail("cannot set RLIMIT_FSIZE");
  unsetenv("DSH_GIT_GATE_FSIZE");

  char cgroup[1024];
  if (read_cgroup(cgroup, sizeof(cgroup)) != 0) return fail("cannot read the cgroup path");

  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return fail("cannot create the control socket");
  struct sockaddr_un address;
  memset(&address, 0, sizeof(address));
  address.sun_family = AF_UNIX;
  if (strlen(control_path) >= sizeof(address.sun_path)) { close(fd); return fail("control socket path is too long"); }
  strcpy(address.sun_path, control_path);
  if (connect(fd, (struct sockaddr *)&address, sizeof(address)) != 0) { close(fd); return fail("cannot connect to the broker control socket"); }

  char ready[1200];
  int length = snprintf(ready, sizeof(ready), "READY %ld %s\n", (long)getpid(), cgroup);
  if (length <= 0 || (size_t)length >= sizeof(ready) || write_all(fd, ready, (size_t)length) != 0) {
    close(fd);
    return fail("cannot report readiness");
  }

  char answer[64];
  size_t used = 0;
  while (used < sizeof(answer) - 1) {
    ssize_t got = read(fd, answer + used, sizeof(answer) - 1 - used);
    if (got < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return fail("control socket read failed");
    }
    if (got == 0) break;
    used += (size_t)got;
    if (memchr(answer, '\n', used) != NULL) break;
  }
  close(fd);
  answer[used] = '\0';
  if (used != 7 || strcmp(answer, "UNLOCK\n") != 0) return fail("the broker did not unlock this execution");

  unsetenv("XDG_RUNTIME_DIR");
  unsetenv("DBUS_SESSION_BUS_ADDRESS");

  /* Let over-limit writes fail with EFBIG instead of killing the child with SIGXFSZ, so Git reports
   * the actual cause ("File too large") and the broker can classify it. RLIMIT_FSIZE still enforces
   * the limit: no byte beyond it can be written. */
  signal(SIGXFSZ, SIG_IGN);

  execv(git_path, &argv[2]);
  fprintf(stderr, "dsh-git-gate: cannot execute %s: %s\n", git_path, strerror(errno));
  return 11;
}
