/*
 * Mode B ("subprocess-os-limits") diagnostics helper.
 *
 * A fixed, host-owned, single-threaded executable that runs one read-only SQLite
 * snapshot of the orchestrator database inside a short-lived OS-isolated sandbox:
 * a private user namespace (host uid mapped to namespace root), mount namespace
 * with a tmpfs root exposing only read-only bind mounts of
 * orchestrator.sqlite, orchestrator.sqlite-wal and orchestrator.sqlite-shm, a new
 * network namespace, dropped capabilities, PR_SET_NO_NEW_PRIVS and a fixed SQL
 * catalog compiled in from src/app/diagnostics/sql-catalog.ts.
 *
 * Usage: helper <absolute-db-path> <attest|serve>
 *
 * Both modes first block reading one line "START\n" from stdin (the parent's
 * start gate), then close stderr and every inherited descriptor except stdin and
 * stdout, then set up the sandbox.
 *
 * Line protocol (stdin -> helper), after START:
 *   STEP <step-id> <row-limit> <param-count> [<param> ...]
 *        <row-limit> is a decimal integer bound as the final SQLite parameter
 *        (the fixed SQL's trailing "LIMIT ?").
 *        Each <param> is either "n" for SQL NULL or the lower-case hex encoding
 *        of the parameter's bytes: UTF-8 text for text parameters, or ASCII
 *        decimal digits (optional leading '-') for integer parameters.
 *        Unknown step ids, wrong parameter counts/kinds/encodings and extra
 *        tokens are refused with "ERR rejected" and the helper exits 4.
 *   QUIT
 *        helper closes SQLite and exits 0.
 *
 * Line protocol (helper -> stdout):
 *   serve mode: "READY" after the read snapshot is established, then for each
 *     accepted STEP: one "COL <hex-column-name>" line per column, one
 *     "ROW <cell> <cell> ..." line per row, then "DONE ok".
 *     Cell encoding: "-" is never used; "N" = NULL, "T<hex>" = text (UTF-8
 *     bytes), "I<decimal>" = 64-bit integer, "D<16 hex>" = IEEE-754 double bits
 *     (most significant byte first), "B<hex>" = blob bytes.
 *     On a SQLite error the helper prints "ERR sqlite" and exits 3.
 *   attest mode: fixed "ATTEST key=value" lines ending with "ATTEST ok=1",
 *     then exits 0. Before READY / attestation, failures are reported as
 *     "ERR setup" (namespaces/mounts/capabilities/attestation checks) or
 *     "ERR open" (database/WAL/snapshot), followed by a non-zero exit.
 *
 * No caller-supplied SQL or command exists: step ids, SQL text, parameter kinds
 * and the special test probes all come from the generated header.
 */

#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <netinet/in.h>
#include <stddef.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "diagnostics-sql-catalog.h"
#include "sqlite3-min.h"

#ifndef PR_SET_NO_NEW_PRIVS
#define PR_SET_NO_NEW_PRIVS 38
#endif
#ifndef PR_GET_NO_NEW_PRIVS
#define PR_GET_NO_NEW_PRIVS 39
#endif
#ifndef PR_CAP_AMBIENT
#define PR_CAP_AMBIENT 47
#endif
#ifndef PR_CAP_AMBIENT_CLEAR_ALL
#define PR_CAP_AMBIENT_CLEAR_ALL 4
#endif

#define DSH_STAGE_ROOT "/tmp/dsh-root"
#define DSH_DB_TARGET "/db/orchestrator.sqlite"
#define DSH_WAL_TARGET "/db/orchestrator.sqlite-wal"
#define DSH_SHM_TARGET "/db/orchestrator.sqlite-shm"
#define MAX_LINE_BYTES (8u * 1024u * 1024u)
#define MAX_PARAM_BYTES (4u * 1024u * 1024u)
#define MAX_PARAMS 64

#if defined(__x86_64__)
#define DSH_EXPECTED_AUDIT_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define DSH_EXPECTED_AUDIT_ARCH AUDIT_ARCH_AARCH64
#elif defined(__i386__)
#define DSH_EXPECTED_AUDIT_ARCH AUDIT_ARCH_I386
#else
#error "unsupported architecture for the diagnostics seccomp filter"
#endif

#ifndef __X32_SYSCALL_BIT
#define __X32_SYSCALL_BIT 0x40000000U
#endif

/* ------------------------------------------------------------------ */
/* Small output/string helpers                                        */
/* ------------------------------------------------------------------ */

struct sb {
  char *p;
  size_t len;
  size_t cap;
};

static void sb_init(struct sb *b) {
  b->p = NULL;
  b->len = 0;
  b->cap = 0;
}

static void sb_free(struct sb *b) {
  free(b->p);
  b->p = NULL;
  b->len = 0;
  b->cap = 0;
}

static void sb_reset(struct sb *b) {
  b->len = 0;
  if (b->p) b->p[0] = '\0';
}

static int sb_reserve(struct sb *b, size_t extra) {
  size_t need, cap;
  char *np;
  if (extra > SIZE_MAX - b->len - 1) return -1;
  need = b->len + extra + 1;
  if (need <= b->cap) return 0;
  cap = b->cap ? b->cap : 64;
  while (cap < need) {
    if (cap > SIZE_MAX / 2) return -1;
    cap *= 2;
  }
  np = (char *)realloc(b->p, cap);
  if (!np) return -1;
  b->p = np;
  b->cap = cap;
  return 0;
}

static int sb_putn(struct sb *b, const void *data, size_t n) {
  if (sb_reserve(b, n) != 0) return -1;
  if (n) memcpy(b->p + b->len, data, n);
  b->len += n;
  b->p[b->len] = '\0';
  return 0;
}

static int sb_puts(struct sb *b, const char *s) {
  return sb_putn(b, s, strlen(s));
}

static int sb_putc(struct sb *b, char c) {
  return sb_putn(b, &c, 1);
}

static int sb_puthex(struct sb *b, const unsigned char *data, size_t len) {
  static const char digits[] = "0123456789abcdef";
  size_t i;
  if (sb_reserve(b, len * 2) != 0) return -1;
  for (i = 0; i < len; i++) {
    b->p[b->len++] = digits[(data[i] >> 4) & 0x0f];
    b->p[b->len++] = digits[data[i] & 0x0f];
  }
  b->p[b->len] = '\0';
  return 0;
}

static int write_all(int fd, const char *buf, size_t len) {
  while (len > 0) {
    ssize_t n = write(fd, buf, len);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (n == 0) return -1;
    buf += n;
    len -= (size_t)n;
  }
  return 0;
}

static void out_line(const char *s) {
  write_all(1, s, strlen(s));
  write_all(1, "\n", 1);
}

static void close_extra_fds(void) {
#ifdef SYS_close_range
  if (syscall(SYS_close_range, 3u, ~0u, 0u) == 0) return;
#endif
  {
    int fd;
    for (fd = 3; fd < 1024; fd++) close(fd);
  }
}

/* ------------------------------------------------------------------ */
/* Line reader for the parent protocol                                */
/* ------------------------------------------------------------------ */

static char inbuf[8192];
static size_t inpos = 0;
static size_t inlen = 0;

/* Returns 1 for a line (newline removed), 0 at EOF without a pending line,
 * -1 on read/allocation error, -2 when a line exceeds MAX_LINE_BYTES. */
static int read_line(struct sb *out) {
  sb_reset(out);
  for (;;) {
    char c;
    if (inpos == inlen) {
      ssize_t n;
      do {
        n = read(0, inbuf, sizeof inbuf);
      } while (n < 0 && errno == EINTR);
      if (n < 0) return -1;
      if (n == 0) return out->len ? 1 : 0;
      inpos = 0;
      inlen = (size_t)n;
    }
    c = inbuf[inpos++];
    if (c == '\n') return 1;
    if (out->len >= MAX_LINE_BYTES) return -2;
    if (sb_putc(out, c) != 0) return -1;
  }
}

/* ------------------------------------------------------------------ */
/* Small file / parsing helpers                                       */
/* ------------------------------------------------------------------ */

static int write_file_all(const char *path, const char *content) {
  int fd = open(path, O_WRONLY | O_CLOEXEC);
  int rc;
  if (fd < 0) return -1;
  rc = write_all(fd, content, strlen(content));
  if (close(fd) != 0) rc = -1;
  return rc;
}

static int read_file_all(const char *path, char *buf, size_t cap, size_t *out_len) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  size_t len = 0;
  if (fd < 0) return -1;
  for (;;) {
    ssize_t n;
    if (len + 1 >= cap) {
      close(fd);
      return -1;
    }
    n = read(fd, buf + len, cap - 1 - len);
    if (n < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return -1;
    }
    if (n == 0) break;
    len += (size_t)n;
  }
  close(fd);
  buf[len] = '\0';
  if (out_len) *out_len = len;
  return 0;
}

static int parse_u64(const char *s, unsigned long long *out) {
  unsigned long long v = 0;
  const char *p;
  if (!s || !*s) return -1;
  for (p = s; *p; p++) {
    unsigned d;
    if (*p < '0' || *p > '9') return -1;
    d = (unsigned)(*p - '0');
    if (v > (ULLONG_MAX - d) / 10ULL) return -1;
    v = v * 10ULL + d;
  }
  *out = v;
  return 0;
}

static int parse_int64_bytes(const unsigned char *p, size_t n, long long *out) {
  unsigned long long v = 0;
  size_t i = 0;
  int neg = 0;
  if (n == 0 || n > 20) return -1;
  if (p[0] == '-') {
    neg = 1;
    i = 1;
    if (n == 1) return -1;
  }
  for (; i < n; i++) {
    unsigned d;
    if (p[i] < '0' || p[i] > '9') return -1;
    d = (unsigned)(p[i] - '0');
    if (v > (ULLONG_MAX - d) / 10ULL) return -1;
    v = v * 10ULL + d;
  }
  if (neg) {
    if (v > 9223372036854775808ULL) return -1;
    if (v == 9223372036854775808ULL) {
      *out = (-9223372036854775807LL - 1);
    } else {
      *out = -(long long)v;
    }
  } else {
    if (v > 9223372036854775807ULL) return -1;
    *out = (long long)v;
  }
  return 0;
}

static int hex_nibble(int c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

/* Decodes hex into out (which must have room for hex_len/2 bytes); returns 0 on success. */
static int decode_hex(const char *hex, size_t hex_len, unsigned char *out, size_t *out_len) {
  size_t i;
  if ((hex_len % 2) != 0) return -1;
  for (i = 0; i < hex_len; i += 2) {
    int hi = hex_nibble((unsigned char)hex[i]);
    int lo = hex_nibble((unsigned char)hex[i + 1]);
    if (hi < 0 || lo < 0) return -1;
    out[i / 2] = (unsigned char)((hi << 4) | lo);
  }
  *out_len = hex_len / 2;
  return 0;
}

/* ------------------------------------------------------------------ */
/* Facts gathered for the attestation                                 */
/* ------------------------------------------------------------------ */

struct facts {
  char uid_map[64];
  char gid_map[64];
  char ifaces[64];
  char connect_err[32];
  char mounts[128];
  char fds[64];
  char pid_ns[64];
  char ipc_ns[64];
  char forbidden[192];
  int pid_value;
  int seccomp_mode;
  unsigned long long caps_eff;
  unsigned long long caps_prm;
  unsigned long long caps_inh;
  unsigned long long caps_bnd;
  int nonewprivs;
  int env_count;
  int db_readable;
  int wal_readable;
  int shm_readable;
  int db_write_open_denied;
  int journal_ok;
  int query_only;
  int temp_store;
  int snapshot;
};

extern char **environ;

static int count_environment(void) {
  int n = 0;
  if (!environ) return 0;
  while (environ[n]) n++;
  return n;
}

static int read_map_line(const char *path, char *out, size_t cap) {
  char buf[256];
  unsigned a, b, c;
  if (read_file_all(path, buf, sizeof buf, NULL) != 0) return -1;
  if (sscanf(buf, "%u %u %u", &a, &b, &c) != 3) return -1;
  if (snprintf(out, cap, "%u %u %u", a, b, c) >= (int)cap) return -1;
  return 0;
}

static int collect_net_ifaces(char *out, size_t cap) {
  /* /proc/self/net/dev reflects the caller's network namespace; sysfs may
   * still describe the namespace the sysfs mount was created in. */
  char buf[4096];
  size_t len = 0;
  int fd = open("/proc/self/net/dev", O_RDONLY | O_CLOEXEC);
  int header = 0;
  size_t pos = 0;
  int count = 0;
  if (fd < 0) return -1;
  for (;;) {
    ssize_t n = read(fd, buf + len, sizeof buf - 1 - len);
    if (n < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return -1;
    }
    if (n == 0) break;
    len += (size_t)n;
    if (len >= sizeof buf - 1) {
      close(fd);
      return -1;
    }
  }
  close(fd);
  buf[len] = '\0';
  while (pos < len) {
    size_t line_end = pos;
    size_t name_start;
    size_t name_end;
    while (line_end < len && buf[line_end] != '\n') line_end++;
    header++;
    if (header > 2) {
      name_start = pos;
      while (name_start < line_end && buf[name_start] == ' ') name_start++;
      name_end = name_start;
      while (name_end < line_end && buf[name_end] != ':') name_end++;
      if (name_end > name_start) {
        size_t name_len = name_end - name_start;
        if (name_len != 2 || memcmp(buf + name_start, "lo", 2) != 0) return -1;
        count++;
      }
    }
    pos = line_end + 1;
  }
  if (count == 0) {
    if (snprintf(out, cap, "none") >= (int)cap) return -1;
  } else {
    if (snprintf(out, cap, "lo") >= (int)cap) return -1;
  }
  return 0;
}

/* A connect attempt to TEST-NET-1 must fail with a fixed, accepted errno. */
static int connect_probe(char *out, size_t cap) {
  int fd;
  int rc;
  int err;
  struct sockaddr_in sa;

  fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  memset(&sa, 0, sizeof sa);
  sa.sin_family = AF_INET;
  sa.sin_port = htons(9);
  if (inet_pton(AF_INET, "192.0.2.1", &sa.sin_addr) != 1) {
    close(fd);
    return -1;
  }
  rc = connect(fd, (struct sockaddr *)&sa, sizeof sa);
  err = errno;
  close(fd);
  if (rc == 0) {
    if (snprintf(out, cap, "connected") >= (int)cap) return -1;
    return -1;
  }
  switch (err) {
    case ENETUNREACH:
      if (snprintf(out, cap, "ENETUNREACH") >= (int)cap) return -1;
      return 0;
    case EHOSTUNREACH:
      if (snprintf(out, cap, "EHOSTUNREACH") >= (int)cap) return -1;
      return 0;
    case ENETDOWN:
      if (snprintf(out, cap, "ENETDOWN") >= (int)cap) return -1;
      return 0;
    case EACCES:
      if (snprintf(out, cap, "EACCES") >= (int)cap) return -1;
      return 0;
    case EPERM:
      if (snprintf(out, cap, "EPERM") >= (int)cap) return -1;
      return 0;
    default:
      if (snprintf(out, cap, "E%d", err) >= (int)cap) return -1;
      return -1;
  }
}

/* ------------------------------------------------------------------ */
/* Capabilities                                                       */
/* ------------------------------------------------------------------ */

static void capset_header(struct __user_cap_header_struct *hdr) {
  memset(hdr, 0, sizeof *hdr);
  hdr->version = _LINUX_CAPABILITY_VERSION_3;
  hdr->pid = 0;
}

static int drop_all_capabilities(void) {
  struct __user_cap_header_struct hdr;
  struct __user_cap_data_struct data[2];
  int cap;

  for (cap = 0; cap <= 63; cap++) {
    /* Bounding set: ignore caps the kernel does not know (EINVAL). */
    prctl(PR_CAPBSET_DROP, (unsigned long)cap, 0, 0, 0);
  }
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -1;
#ifdef PR_CAP_AMBIENT
  prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0);
#endif
  capset_header(&hdr);
  memset(data, 0, sizeof data);
  if (syscall(SYS_capset, &hdr, data) != 0) return -1;
  return 0;
}

static void read_capabilities(unsigned long long *eff, unsigned long long *prm, unsigned long long *inh) {
  struct __user_cap_header_struct hdr;
  struct __user_cap_data_struct data[2];
  capset_header(&hdr);
  memset(data, 0, sizeof data);
  if (syscall(SYS_capget, &hdr, data) != 0) {
    *eff = ~0ULL;
    *prm = ~0ULL;
    *inh = ~0ULL;
    return;
  }
  *eff = (unsigned long long)data[0].effective | ((unsigned long long)data[1].effective << 32);
  *prm = (unsigned long long)data[0].permitted | ((unsigned long long)data[1].permitted << 32);
  *inh = (unsigned long long)data[0].inheritable | ((unsigned long long)data[1].inheritable << 32);
}

static unsigned long long read_bounding_set(void) {
  unsigned long long set = 0;
  int cap;
  for (cap = 0; cap <= 63; cap++) {
    int rc = prctl(PR_CAPBSET_READ, (unsigned long)cap, 0, 0, 0);
    if (rc == 1) set |= (1ULL << cap);
  }
  return set;
}

/* ------------------------------------------------------------------ */
/* Filesystem / namespace setup                                       */
/* ------------------------------------------------------------------ */

static int read_ns_link(const char *path, char *out, size_t cap) {
  ssize_t n = readlink(path, out, cap - 1);
  if (n <= 0 || (size_t)n >= cap) return -1;
  out[n] = '\0';
  return 0;
}

static void bpf_push_stmt(struct sock_filter *filter, size_t *count, unsigned short code, unsigned int k) {
  filter[*count].code = code;
  filter[*count].jt = 0;
  filter[*count].jf = 0;
  filter[*count].k = k;
  (*count)++;
}

static void bpf_push_jump(struct sock_filter *filter, size_t *count, unsigned short code, unsigned char jt, unsigned char jf, unsigned int k) {
  filter[*count].code = code;
  filter[*count].jt = jt;
  filter[*count].jf = jf;
  filter[*count].k = k;
  (*count)++;
}

static void bpf_push_eq_deny(struct sock_filter *filter, size_t *count, unsigned int nr) {
  filter[*count].code = (unsigned short)(BPF_JMP | BPF_JEQ | BPF_K);
  filter[*count].jt = 0;
  filter[*count].jf = 1;
  filter[*count].k = nr;
  (*count)++;
  bpf_push_stmt(filter, count, (unsigned short)(BPF_RET | BPF_K), SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA));
}

/* Installs a seccomp-BPF denylist for process-control and host-namespace syscalls. */
static int install_seccomp_filter(int outer) {
  struct sock_filter filter[128];
  struct sock_fprog program;
  size_t count = 0;

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -1;
  /* Validate the syscall ABI first: unsupported architecture values are denied. */
  bpf_push_stmt(filter, &count, (unsigned short)(BPF_LD | BPF_W | BPF_ABS), (unsigned int)offsetof(struct seccomp_data, arch));
  bpf_push_jump(filter, &count, (unsigned short)(BPF_JMP | BPF_JEQ | BPF_K), 1, 0, (unsigned int)DSH_EXPECTED_AUDIT_ARCH);
  bpf_push_stmt(filter, &count, (unsigned short)(BPF_RET | BPF_K), SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA));
  bpf_push_stmt(filter, &count, (unsigned short)(BPF_LD | BPF_W | BPF_ABS), (unsigned int)offsetof(struct seccomp_data, nr));
#if defined(__x86_64__)
  /* Reject the x32 ABI syscall-number range before matching native numbers. */
  bpf_push_jump(filter, &count, (unsigned short)(BPF_JMP | BPF_JSET | BPF_K), 0, 1, (unsigned int)__X32_SYSCALL_BIT);
  bpf_push_stmt(filter, &count, (unsigned short)(BPF_RET | BPF_K), SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA));
#endif
#define DENY_SYSCALL(nr) bpf_push_eq_deny(filter, &count, (unsigned int)(nr))
#ifdef SYS_kill
  DENY_SYSCALL(SYS_kill);
#endif
#ifdef SYS_tkill
  DENY_SYSCALL(SYS_tkill);
#endif
#ifdef SYS_tgkill
  DENY_SYSCALL(SYS_tgkill);
#endif
#ifdef SYS_pidfd_open
  DENY_SYSCALL(SYS_pidfd_open);
#endif
#ifdef SYS_pidfd_send_signal
  DENY_SYSCALL(SYS_pidfd_send_signal);
#endif
#ifdef SYS_pidfd_getfd
  DENY_SYSCALL(SYS_pidfd_getfd);
#endif
#ifdef SYS_ptrace
  DENY_SYSCALL(SYS_ptrace);
#endif
#ifdef SYS_process_vm_readv
  DENY_SYSCALL(SYS_process_vm_readv);
#endif
#ifdef SYS_process_vm_writev
  DENY_SYSCALL(SYS_process_vm_writev);
#endif
#ifdef SYS_kcmp
  DENY_SYSCALL(SYS_kcmp);
#endif
#ifdef SYS_setns
  DENY_SYSCALL(SYS_setns);
#endif
#ifdef SYS_unshare
  DENY_SYSCALL(SYS_unshare);
#endif
#ifdef SYS_mount
  DENY_SYSCALL(SYS_mount);
#endif
#ifdef SYS_umount2
  DENY_SYSCALL(SYS_umount2);
#endif
#ifdef SYS_pivot_root
  DENY_SYSCALL(SYS_pivot_root);
#endif
#ifdef SYS_chroot
  DENY_SYSCALL(SYS_chroot);
#endif
#ifdef SYS_reboot
  DENY_SYSCALL(SYS_reboot);
#endif
#ifdef SYS_kexec_load
  DENY_SYSCALL(SYS_kexec_load);
#endif
#ifdef SYS_init_module
  DENY_SYSCALL(SYS_init_module);
#endif
#ifdef SYS_finit_module
  DENY_SYSCALL(SYS_finit_module);
#endif
#ifdef SYS_delete_module
  DENY_SYSCALL(SYS_delete_module);
#endif
#ifdef SYS_swapon
  DENY_SYSCALL(SYS_swapon);
#endif
#ifdef SYS_swapoff
  DENY_SYSCALL(SYS_swapoff);
#endif
#ifdef SYS_bpf
  DENY_SYSCALL(SYS_bpf);
#endif
#ifdef SYS_perf_event_open
  DENY_SYSCALL(SYS_perf_event_open);
#endif
#ifdef SYS_io_uring_setup
  DENY_SYSCALL(SYS_io_uring_setup);
#endif
#ifdef SYS_io_uring_enter
  DENY_SYSCALL(SYS_io_uring_enter);
#endif
#ifdef SYS_io_uring_register
  DENY_SYSCALL(SYS_io_uring_register);
#endif
  if (outer) {
    /* The host-PID-namespace bootstrap supervisor only waits for and reaps the child. */
#ifdef SYS_fork
    DENY_SYSCALL(SYS_fork);
#endif
#ifdef SYS_vfork
    DENY_SYSCALL(SYS_vfork);
#endif
#ifdef SYS_clone
    DENY_SYSCALL(SYS_clone);
#endif
#ifdef SYS_clone3
    DENY_SYSCALL(SYS_clone3);
#endif
#ifdef SYS_execve
    DENY_SYSCALL(SYS_execve);
#endif
#ifdef SYS_execveat
    DENY_SYSCALL(SYS_execveat);
#endif
#ifdef SYS_open
    DENY_SYSCALL(SYS_open);
#endif
#ifdef SYS_openat
    DENY_SYSCALL(SYS_openat);
#endif
#ifdef SYS_openat2
    DENY_SYSCALL(SYS_openat2);
#endif
#ifdef SYS_socket
    DENY_SYSCALL(SYS_socket);
#endif
#ifdef SYS_connect
    DENY_SYSCALL(SYS_connect);
#endif
  }
#undef DENY_SYSCALL
  bpf_push_stmt(filter, &count, (unsigned short)(BPF_RET | BPF_K), SECCOMP_RET_ALLOW);
  if (count > 128) return -1;
  program.len = (unsigned short)count;
  program.filter = filter;
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) != 0) return -1;
  return 0;
}

static const char *probe_errno_name(int value) {
  if (value == 0) return "OK";
  if (value == EPERM) return "EPERM";
  if (value == EACCES) return "EACCES";
  if (value == ESRCH) return "ESRCH";
  if (value == EFAULT) return "EFAULT";
  if (value == EINVAL) return "EINVAL";
  return "ERR";
}

static int forbidden_probe_errno(const char *name) {
  long result;
  errno = 0;
  if (strcmp(name, "kill") == 0) {
#ifdef SYS_kill
    result = syscall(SYS_kill, 1, 0);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "ptrace") == 0) {
#ifdef SYS_ptrace
    result = syscall(SYS_ptrace, 0, 0, 0, 0);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "process_vm_readv") == 0) {
#ifdef SYS_process_vm_readv
    result = syscall(SYS_process_vm_readv, (pid_t)0, NULL, 0, NULL, 0);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "setns") == 0) {
#ifdef SYS_setns
    result = syscall(SYS_setns, -1, 0);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "unshare") == 0) {
#ifdef SYS_unshare
    result = syscall(SYS_unshare, 0);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "mount") == 0) {
#ifdef SYS_mount
    result = syscall(SYS_mount, NULL, NULL, NULL, 0, NULL);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "io_uring_setup") == 0) {
#ifdef SYS_io_uring_setup
    result = syscall(SYS_io_uring_setup, 0, NULL);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "io_uring_enter") == 0) {
#ifdef SYS_io_uring_enter
    result = syscall(SYS_io_uring_enter, 0, 0, 0, 0, NULL, 0);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "io_uring_register") == 0) {
#ifdef SYS_io_uring_register
    result = syscall(SYS_io_uring_register, 0, 0, NULL, 0);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "openat") == 0) {
#ifdef SYS_openat
    result = syscall(SYS_openat, -100, "/etc/passwd", O_RDONLY, 0);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "socket") == 0) {
#ifdef SYS_socket
    result = syscall(SYS_socket, AF_INET, SOCK_STREAM, 0);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "connect") == 0) {
#ifdef SYS_connect
    result = syscall(SYS_connect, -1, NULL, 0);
#else
    return ENOSYS;
#endif
  } else if (strcmp(name, "x32") == 0) {
#if defined(__x86_64__)
#ifdef SYS_getpid
    result = syscall((long)__X32_SYSCALL_BIT | (long)SYS_getpid);
#else
    return ENOSYS;
#endif
#else
    return ENOSYS;
#endif
  } else {
    return EINVAL;
  }
  return result < 0 ? errno : 0;
}

static const char *const forbidden_probe_names[] = {
  "kill", "ptrace", "process_vm_readv", "setns", "unshare", "mount",
  "io_uring_setup", "io_uring_enter", "io_uring_register",
#if defined(__x86_64__)
  "x32",
#endif
};

static const char *const supervisor_probe_names[] = {
  "io_uring_setup", "io_uring_enter", "io_uring_register", "openat", "socket", "connect",
};

static void probe_named_syscalls(const char *const *names, size_t name_count, char *out, size_t cap) {
  size_t used = 0;
  size_t index;
  out[0] = '\0';
  for (index = 0; index < name_count; index++) {
    char item[80];
    int value = forbidden_probe_errno(names[index]);
    int n = snprintf(item, sizeof item, "%s%s=%s", index == 0 ? "" : ",", names[index], probe_errno_name(value));
    if (n <= 0 || (size_t)n >= sizeof item || used + (size_t)n >= cap) break;
    memcpy(out + used, item, (size_t)n);
    used += (size_t)n;
    out[used] = '\0';
  }
}

static void probe_forbidden_syscalls(char *out, size_t cap) {
  probe_named_syscalls(forbidden_probe_names, sizeof forbidden_probe_names / sizeof forbidden_probe_names[0], out, cap);
}

static int read_status_seccomp(int selfd) {
  int fd;
  char buffer[4096];
  ssize_t n;
  char *line;
  if (selfd < 0) return -1;
  fd = openat(selfd, "status", O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  n = 0;
  for (;;) {
    ssize_t got = read(fd, buffer + n, sizeof buffer - 1 - (size_t)n);
    if (got < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (got == 0) break;
    n += got;
    if ((size_t)n >= sizeof buffer - 1) break;
  }
  close(fd);
  buffer[n > 0 ? (size_t)n : 0] = '\0';
  line = strstr(buffer, "\nSeccomp:");
  if (line != NULL) {
    int value = 0;
    if (sscanf(line + 1, "Seccomp:%d", &value) == 1) return value;
  }
  if (strncmp(buffer, "Seccomp:", 8) == 0) {
    int value = 0;
    if (sscanf(buffer, "Seccomp:%d", &value) == 1) return value;
  }
  return -1;
}

/*
 * Two-stage bootstrap for the pids.max=1 constraint: the helper process enters a
 * new user namespace and unshares mount, network, IPC and PID namespaces, then
 * forks. The child (PID 1 in the new PID namespace) blocks reading START while the
 * parent places it in the per-request cgroup, verifies pids.current=1 and applies
 * RLIMIT_CPU. The outer process stays outside that cgroup, drops all capabilities,
 * installs a restrictive seccomp filter and only reaps the child.
 */
static int bootstrap_namespaces(void) {
  uid_t outer_uid = getuid();
  gid_t outer_gid = getgid();
  char map[64];
  char line[512];
  pid_t child;
  int status;
  int n;

  if (unshare(CLONE_NEWUSER) != 0) return -1;
  if (write_file_all("/proc/self/setgroups", "deny") != 0) return -1;
  if (snprintf(map, sizeof map, "0 %u 1\n", (unsigned)outer_gid) >= (int)sizeof map) return -1;
  if (write_file_all("/proc/self/gid_map", map) != 0) return -1;
  if (snprintf(map, sizeof map, "0 %u 1\n", (unsigned)outer_uid) >= (int)sizeof map) return -1;
  if (write_file_all("/proc/self/uid_map", map) != 0) return -1;
  if (getuid() != 0 || getgid() != 0) return -1;
  if (unshare(CLONE_NEWNS | CLONE_NEWNET | CLONE_NEWIPC | CLONE_NEWPID) != 0) return -1;
  child = fork();
  if (child < 0) return -1;
  if (child == 0) return 0;

  n = snprintf(line, sizeof line, "CHILD %d\n", (int)child);
  if (n <= 0 || n >= (int)sizeof line) _exit(66);
  if (write_all(1, line, (size_t)n) != 0) _exit(66);
  if (drop_all_capabilities() != 0) _exit(72);
  if (install_seccomp_filter(1) != 0) _exit(72);
  {
    char probe[320];
    probe_named_syscalls(supervisor_probe_names,
      sizeof supervisor_probe_names / sizeof supervisor_probe_names[0], probe, sizeof probe);
    n = snprintf(line, sizeof line, "SUPERVISOR forbidden=%s\n", probe);
    if (n > 0 && n < (int)sizeof line) write_all(1, line, (size_t)n);
  }
  close(0);
  close(1);
  for (;;) {
    pid_t waited = waitpid(child, &status, 0);
    if (waited == child) break;
    if (waited < 0 && errno == EINTR) continue;
    _exit(70);
  }
  if (WIFEXITED(status)) _exit(WEXITSTATUS(status));
  if (WIFSIGNALED(status)) _exit(128 + WTERMSIG(status));
  _exit(71);
}

static int check_root_only_db(void) {
  DIR *d = opendir("/");
  struct dirent *e;
  int count = 0;
  int ok = 1;
  if (!d) return -1;
  while ((e = readdir(d)) != NULL) {
    if (strcmp(e->d_name, ".") == 0 || strcmp(e->d_name, "..") == 0) continue;
    count++;
    if (strcmp(e->d_name, "db") != 0) ok = 0;
  }
  closedir(d);
  return (ok && count == 1) ? 0 : -1;
}

static int check_no_etc_passwd(void) {
  int fd = open("/etc/passwd", O_RDONLY | O_CLOEXEC);
  int err;
  if (fd >= 0) {
    close(fd);
    return -1;
  }
  err = errno;
  if (err == ENOENT || err == ENOTDIR) return 0;
  return -1;
}

/* Summarizes the mounts reachable from the sandbox root (must be exactly the
 * read-only tmpfs root and the three read-only database file bind mounts). */
static int summarize_mounts(int selfd, char *out, size_t cap) {
  int fd;
  struct sb b;
  char tmp[8192];
  ssize_t n;
  int read_ok = 0;
  int root_seen = 0, root_ok = 0, db_ok = 0, wal_ok = 0, shm_ok = 0, other = 0;
  char *save = NULL;
  char *line;

  fd = openat(selfd, "mountinfo", O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  sb_init(&b);
  for (;;) {
    n = read(fd, tmp, sizeof tmp);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (n == 0) {
      read_ok = 1;
      break;
    }
    if (sb_putn(&b, tmp, (size_t)n) != 0) break;
  }
  close(fd);
  if (!read_ok || b.p == NULL) {
    sb_free(&b);
    return -1;
  }

  for (line = strtok_r(b.p, "\n", &save); line != NULL; line = strtok_r(NULL, "\n", &save)) {
    char *tok[64];
    int nt = 0;
    int sep = -1;
    char *p = line;
    const char *mnt;
    const char *fstype;
    int ro = 0;
    char *opts_copy;
    char *osave = NULL;
    char *ot;

    while (nt < 64) {
      while (*p == ' ') p++;
      if (!*p) break;
      tok[nt++] = p;
      while (*p && *p != ' ') p++;
      if (*p) *p++ = '\0';
    }
    if (nt < 7) continue;
    for (int i = 6; i < nt; i++) {
      if (strcmp(tok[i], "-") == 0) {
        sep = i;
        break;
      }
    }
    if (sep < 0 || sep + 1 >= nt) continue;
    mnt = tok[4];
    fstype = tok[sep + 1];

    opts_copy = strdup(tok[5]);
    if (!opts_copy) {
      sb_free(&b);
      return -1;
    }
    for (ot = strtok_r(opts_copy, ",", &osave); ot != NULL; ot = strtok_r(NULL, ",", &osave)) {
      if (strcmp(ot, "ro") == 0) ro = 1;
    }
    free(opts_copy);

    if (strcmp(mnt, "/") == 0) {
      root_seen = 1;
      if (ro && strcmp(fstype, "tmpfs") == 0) root_ok = 1;
    } else if (strcmp(mnt, "/db/orchestrator.sqlite") == 0) {
      if (ro) db_ok = 1;
    } else if (strcmp(mnt, "/db/orchestrator.sqlite-wal") == 0) {
      if (ro) wal_ok = 1;
    } else if (strcmp(mnt, "/db/orchestrator.sqlite-shm") == 0) {
      if (ro) shm_ok = 1;
    } else {
      other++;
    }
  }
  sb_free(&b);

  if (!root_seen || !root_ok || !db_ok || !wal_ok || !shm_ok || other != 0) return -1;
  if (snprintf(out, cap, "root=tmpfs:ro;db=ro;wal=ro;shm=ro;other=0") >= (int)cap) return -1;
  return 0;
}

/* Lists the process's open descriptors from /proc/self/fd (through a pre-opened
 * /proc/self) ignoring the descriptors used for this introspection itself.
 * Succeeds only when the remaining set is exactly {0, 1}. */
static int collect_fds(int selfd, int helper_fd, char *out, size_t cap) {
  int fdd;
  int dupfd;
  DIR *d;
  struct dirent *e;
  int seen0 = 0, seen1 = 0, extra = 0;

  fdd = openat(selfd, "fd", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (fdd < 0) return -1;
  dupfd = dup(fdd);
  if (dupfd < 0) {
    close(fdd);
    return -1;
  }
  d = fdopendir(dupfd);
  if (!d) {
    close(dupfd);
    close(fdd);
    return -1;
  }
  while ((e = readdir(d)) != NULL) {
    char *end = NULL;
    long v;
    if (e->d_name[0] == '.') continue;
    v = strtol(e->d_name, &end, 10);
    if (!end || *end != '\0' || v < 0) continue;
    if (v == selfd || v == fdd || v == dupfd || v == helper_fd) continue;
    if (v == 0) seen0 = 1;
    else if (v == 1) seen1 = 1;
    else extra++;
  }
  closedir(d); /* also closes dupfd */
  close(fdd);
  if (extra != 0 || !seen0 || !seen1) return -1;
  if (snprintf(out, cap, "0,1") >= (int)cap) return -1;
  return 0;
}

/* Returns 0 when the path is an existing readable regular file, -1 otherwise. */
static int probe_readable_regular(const char *path) {
  struct stat st;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return -1;
  }
  close(fd);
  return 0;
}

/* Returns 1 when an O_RDWR open is refused with a read-only/permission error. */
static int probe_write_denied(const char *path) {
  int fd = open(path, O_RDWR | O_CLOEXEC);
  int err;
  if (fd >= 0) {
    close(fd);
    return 0;
  }
  err = errno;
  return (err == EACCES || err == EROFS || err == EPERM) ? 1 : 0;
}

static int setup_sandbox(const char *db_path, int attest, struct facts *f, int *devnull_out) {
  char src_db[3008];
  char src_wal[3020];
  char src_shm[3020];
  const char *sources[3];
  const char *targets[3];
  char fdp_path[3][48];
  int srcfd[3];
  int i;
  int selfd = -1;
  int devnull_fd = -1;

  *devnull_out = -1;
  sources[0] = src_db;
  sources[1] = src_wal;
  sources[2] = src_shm;
  targets[0] = DSH_STAGE_ROOT DSH_DB_TARGET;
  targets[1] = DSH_STAGE_ROOT DSH_WAL_TARGET;
  targets[2] = DSH_STAGE_ROOT DSH_SHM_TARGET;
  srcfd[0] = srcfd[1] = srcfd[2] = -1;
  if (snprintf(src_db, sizeof src_db, "%s", db_path) >= (int)sizeof src_db) return -1;
  if (snprintf(src_wal, sizeof src_wal, "%s-wal", db_path) >= (int)sizeof src_wal) return -1;
  if (snprintf(src_shm, sizeof src_shm, "%s-shm", db_path) >= (int)sizeof src_shm) return -1;

  /* Namespaces (user, mount, network, IPC and PID) were created by the
   * bootstrap before fork; this child is PID 1 in the new PID namespace. */
  if (getuid() != 0 || getgid() != 0) return -1;
  if (getpid() != 1) return -1;
  f->pid_value = (int)getpid();
  if (read_map_line("/proc/self/uid_map", f->uid_map, sizeof f->uid_map) != 0) return -1;
  if (read_map_line("/proc/self/gid_map", f->gid_map, sizeof f->gid_map) != 0) return -1;
  if (read_ns_link("/proc/self/ns/pid", f->pid_ns, sizeof f->pid_ns) != 0) return -1;
  if (read_ns_link("/proc/self/ns/ipc", f->ipc_ns, sizeof f->ipc_ns) != 0) return -1;

  /* Fixed network facts: only loopback, and a TEST-NET-1 connect must fail. */
  if (collect_net_ifaces(f->ifaces, sizeof f->ifaces) != 0) return -1;
  if (connect_probe(f->connect_err, sizeof f->connect_err) != 0) return -1;

  /* Open the three fixed source files before mounting the private root, so
   * bind sources are unaffected when a source lives under /tmp (which the
   * private mount namespace over-mounts). The binds reference these exact
   * opened files through /proc/self/fd; no other path is ever exposed. */
  for (i = 0; i < 3; i++) {
    srcfd[i] = open(sources[i], O_RDONLY | O_CLOEXEC);
    if (srcfd[i] < 0) goto fail;
    if (snprintf(fdp_path[i], sizeof fdp_path[i], "/proc/self/fd/%d", srcfd[i]) >= (int)sizeof fdp_path[i]) goto fail;
  }

  /* Private mount namespace with a minimal tmpfs root. */
  if (mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL) != 0) goto fail;
  if (mount("tmpfs", "/tmp", "tmpfs", MS_NOSUID | MS_NODEV | MS_NOEXEC, "size=1m,mode=755") != 0) goto fail;
  if (mkdir(DSH_STAGE_ROOT, 0755) != 0) goto fail;
  if (mount("tmpfs", DSH_STAGE_ROOT, "tmpfs", MS_NOSUID | MS_NODEV | MS_NOEXEC, "size=4m,mode=755") != 0) goto fail;
  if (mkdir(DSH_STAGE_ROOT "/db", 0555) != 0) goto fail;

  /* Helper-owned /dev/null, opened before pivot and used only to reserve a
   * descriptor >= 2 while SQLite opens its files. SQLite's unix VFS refuses
   * file descriptors below 3 (SQLITE_MINIMUM_FILE_DESCRIPTOR): with stderr
   * closed, the database file would otherwise land on fd 2 and be rejected. */
  devnull_fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
  if (devnull_fd < 0) goto fail;

  for (i = 0; i < 3; i++) {
    int fd = open(targets[i], O_CREAT | O_RDONLY | O_CLOEXEC, 0444);
    if (fd < 0) goto fail;
    close(fd);
  }

  /* Bind only the three fixed database files, each read-only. */
  for (i = 0; i < 3; i++) {
    if (mount(fdp_path[i], targets[i], NULL, MS_BIND, NULL) != 0) goto fail;
    /* Preserve restrictive flags inherited from the source mount: a bind of a
     * nosuid/nodev mount (for example the host /tmp tmpfs) carries locked
     * flags, and a remount that omits them is refused with EPERM. */
    if (mount(NULL, targets[i], NULL, MS_BIND | MS_REMOUNT | MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL) != 0) goto fail;
    close(srcfd[i]);
    srcfd[i] = -1;
  }

  if (mkdir(DSH_STAGE_ROOT "/.oldroot", 0700) != 0) goto fail;

  if (attest) {
    selfd = open("/proc/self", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (selfd < 0) goto fail;
  }

  if (syscall(SYS_pivot_root, DSH_STAGE_ROOT, DSH_STAGE_ROOT "/.oldroot") != 0) goto fail;
  if (chdir("/") != 0) goto fail;
  if (umount2("/.oldroot", MNT_DETACH) != 0) goto fail;
  if (rmdir("/.oldroot") != 0) goto fail;

  /* The root tmpfs itself becomes read-only after layout is complete. */
  if (mount(NULL, "/", NULL, MS_REMOUNT | MS_RDONLY, NULL) != 0) goto fail;

  if (check_root_only_db() != 0) goto fail;
  if (check_no_etc_passwd() != 0) goto fail;

  /* Drop every capability, prevent privilege regain and deny process-control,
   * namespace and host-control syscalls for the rest of the helper's life. */
  if (drop_all_capabilities() != 0) goto fail;
  if (install_seccomp_filter(0) != 0) goto fail;
  read_capabilities(&f->caps_eff, &f->caps_prm, &f->caps_inh);
  f->caps_bnd = read_bounding_set();
  f->nonewprivs = (prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) == 1) ? 1 : 0;
  f->env_count = count_environment();

  if (attest) {
    /* Self-introspection through the pre-opened /proc/self directory: the
     * fresh mountinfo reflects the post-pivot mount namespace. */
    f->seccomp_mode = read_status_seccomp(selfd);
    probe_forbidden_syscalls(f->forbidden, sizeof f->forbidden);
    if (summarize_mounts(selfd, f->mounts, sizeof f->mounts) != 0) goto fail;
    if (collect_fds(selfd, devnull_fd, f->fds, sizeof f->fds) != 0) goto fail;
    close(selfd);
    selfd = -1;
  }
  *devnull_out = devnull_fd;
  devnull_fd = -1;
  return 0;

fail:
  for (i = 0; i < 3; i++) {
    if (srcfd[i] >= 0) close(srcfd[i]);
  }
  if (selfd >= 0) close(selfd);
  if (devnull_fd >= 0) close(devnull_fd);
  return -1;
}

/* ------------------------------------------------------------------ */
/* SQLite read-only WAL snapshot                                      */
/* ------------------------------------------------------------------ */

static int exec_noresult(sqlite3 *db, const char *sql) {
  return sqlite3_exec(db, sql, NULL, NULL, NULL);
}

static int query_text(sqlite3 *db, const char *sql, char *out, size_t cap) {
  sqlite3_stmt *stmt = NULL;
  int rc = sqlite3_prepare_v2(db, sql, -1, &stmt, NULL);
  if (rc != SQLITE_OK) {
    if (stmt) sqlite3_finalize(stmt);
    return -1;
  }
  rc = sqlite3_step(stmt);
  if (rc == SQLITE_ROW) {
    const unsigned char *text = sqlite3_column_text(stmt, 0);
    int n = sqlite3_column_bytes(stmt, 0);
    if (text && n >= 0 && (size_t)n < cap) {
      memcpy(out, text, (size_t)n);
      out[n] = '\0';
      rc = 0;
    } else {
      rc = -1;
    }
  } else {
    rc = -1;
  }
  sqlite3_finalize(stmt);
  return rc;
}

/* Returns 0 on success, -2 for an open/WAL/snapshot failure, -3 for a
 * read-only isolation violation. Fills the attestation facts as a side effect. */
static int open_database(struct facts *f, sqlite3 **out_db) {
  sqlite3 *db = NULL;
  char text[64];
  sqlite3_stmt *stmt = NULL;
  int rc;

  if (probe_readable_regular(DSH_DB_TARGET) != 0) return -2;
  if (probe_readable_regular(DSH_WAL_TARGET) != 0) return -2;
  if (probe_readable_regular(DSH_SHM_TARGET) != 0) return -2;
  f->db_readable = 1;
  f->wal_readable = 1;
  f->shm_readable = 1;

  /* The read-only bind mounts must refuse O_RDWR for all three files. */
  if (!probe_write_denied(DSH_DB_TARGET)) return -3;
  if (!probe_write_denied(DSH_WAL_TARGET)) return -3;
  if (!probe_write_denied(DSH_SHM_TARGET)) return -3;
  f->db_write_open_denied = 1;

  rc = sqlite3_open_v2(DSH_DB_TARGET, &db, SQLITE_OPEN_READONLY, NULL);
  if (rc != SQLITE_OK || !db) {
    if (db) sqlite3_close(db);
    return -2;
  }

  /* Connection-local pragmas only; the database itself is never written. */
  if (exec_noresult(db, "PRAGMA query_only=ON") != SQLITE_OK) goto open_fail;
  if (exec_noresult(db, "PRAGMA temp_store=MEMORY") != SQLITE_OK) goto open_fail;

  if (query_text(db, "PRAGMA query_only", text, sizeof text) != 0) goto open_fail;
  if (strcmp(text, "1") != 0) goto open_fail;
  f->query_only = 1;

  if (query_text(db, "PRAGMA temp_store", text, sizeof text) != 0) goto open_fail;
  if (strcmp(text, "2") != 0) goto open_fail;
  f->temp_store = 2;

  if (query_text(db, "PRAGMA journal_mode", text, sizeof text) != 0) goto open_fail;
  if (strcmp(text, "wal") != 0) goto open_fail;
  f->journal_ok = 1;

  /* Begin one read transaction and establish its WAL snapshot before READY. */
  if (exec_noresult(db, "BEGIN") != SQLITE_OK) goto open_fail;
  rc = sqlite3_prepare_v2(db, "SELECT count(*) FROM sqlite_master", -1, &stmt, NULL);
  if (rc != SQLITE_OK) goto open_fail;
  for (;;) {
    rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW) continue;
    break;
  }
  sqlite3_finalize(stmt);
  stmt = NULL;
  if (rc != SQLITE_DONE) goto open_fail;
  f->snapshot = 1;

  *out_db = db;
  return 0;

open_fail:
  if (stmt) sqlite3_finalize(stmt);
  sqlite3_close(db);
  return -2;
}

static void print_attestation(const struct facts *f) {
  char line[512];
  snprintf(line, sizeof line, "ATTEST uid=%u", (unsigned)getuid());
  out_line(line);
  snprintf(line, sizeof line, "ATTEST gid=%u", (unsigned)getgid());
  out_line(line);
  snprintf(line, sizeof line, "ATTEST uid_map=%s", f->uid_map);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST gid_map=%s", f->gid_map);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST caps_eff=%016llx", f->caps_eff);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST caps_prm=%016llx", f->caps_prm);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST caps_inh=%016llx", f->caps_inh);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST caps_bnd=%016llx", f->caps_bnd);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST nonewprivs=%d", f->nonewprivs);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST env_count=%d", f->env_count);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST fds=%s", f->fds);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST net_ifaces=%s", f->ifaces);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST connect=%s", f->connect_err);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST db_readable=%d", f->db_readable);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST wal_readable=%d", f->wal_readable);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST shm_readable=%d", f->shm_readable);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST db_write_open_denied=%d", f->db_write_open_denied);
  out_line(line);
  out_line("ATTEST etc_passwd=absent");
  out_line("ATTEST root_entries=db");
  snprintf(line, sizeof line, "ATTEST mounts=%s", f->mounts);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST journal_mode=%s", f->journal_ok ? "wal" : "other");
  out_line(line);
  snprintf(line, sizeof line, "ATTEST query_only=%d", f->query_only);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST temp_store=%d", f->temp_store);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST snapshot=%d", f->snapshot);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST pid=%d", f->pid_value);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST pid_ns=%s", f->pid_ns);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST ipc_ns=%s", f->ipc_ns);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST seccomp=%d", f->seccomp_mode);
  out_line(line);
  snprintf(line, sizeof line, "ATTEST forbidden=%s", f->forbidden);
  out_line(line);
  out_line("ATTEST ok=1");
}

/* ------------------------------------------------------------------ */
/* Step execution (serve mode)                                        */
/* ------------------------------------------------------------------ */

static const dsh_sql_step_definition *find_step(const char *id) {
  int i;
  for (i = 0; i < DSH_SQL_STEP_COUNT; i++) {
    if (strcmp(dsh_sql_steps[i].id, id) == 0) return &dsh_sql_steps[i];
  }
  return NULL;
}

static int append_cell(struct sb *b, sqlite3_stmt *stmt, int col) {
  int type = sqlite3_column_type(stmt, col);
  char tmp[64];
  switch (type) {
    case SQLITE_NULL:
      return sb_putc(b, 'N');
    case SQLITE_INTEGER:
      snprintf(tmp, sizeof tmp, "I%lld", (long long)sqlite3_column_int64(stmt, col));
      return sb_puts(b, tmp);
    case SQLITE_FLOAT: {
      double d = sqlite3_column_double(stmt, col);
      uint64_t bits;
      memcpy(&bits, &d, sizeof bits);
      snprintf(tmp, sizeof tmp, "D%016llx", (unsigned long long)bits);
      return sb_puts(b, tmp);
    }
    case SQLITE_TEXT: {
      const unsigned char *text = sqlite3_column_text(stmt, col);
      int n = sqlite3_column_bytes(stmt, col);
      if (!text && n > 0) return -1;
      if (sb_putc(b, 'T') != 0) return -1;
      return sb_puthex(b, text ? text : (const unsigned char *)"", (size_t)(n > 0 ? n : 0));
    }
    case SQLITE_BLOB: {
      const void *blob = sqlite3_column_blob(stmt, col);
      int n = sqlite3_column_bytes(stmt, col);
      if (!blob && n > 0) return -1;
      if (sb_putc(b, 'B') != 0) return -1;
      return sb_puthex(b, (const unsigned char *)(blob ? blob : ""), (size_t)(n > 0 ? n : 0));
    }
    default:
      return -1;
  }
}

static int reject_step(void) {
  out_line("ERR rejected");
  return 2;
}

static int handle_special_step(sqlite3 *db, const dsh_sql_step_definition *def) {
  (void)db;
  if (strcmp(def->id, "diagnostic_probe.sleep") == 0) {
    struct sb b;
    struct timespec ts;
    sb_init(&b);
    if (sb_puts(&b, "COL ") != 0 || sb_puthex(&b, (const unsigned char *)"slept", 5) != 0 || sb_putc(&b, '\n') != 0) {
      sb_free(&b);
      out_line("ERR sqlite");
      return 1;
    }
    write_all(1, b.p, b.len);
    sb_free(&b);
    ts.tv_sec = 2;
    ts.tv_nsec = 0;
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {
    }
    out_line("ROW I1");
    out_line("DONE ok");
    return 0;
  }
  if (strcmp(def->id, "diagnostic_probe.fork") == 0) {
    struct sb b;
    pid_t p;
    int err = 0;
    char row[64];
    sb_init(&b);
    if (sb_puts(&b, "COL ") != 0 || sb_puthex(&b, (const unsigned char *)"errno", 5) != 0 || sb_putc(&b, '\n') != 0) {
      sb_free(&b);
      out_line("ERR sqlite");
      return 1;
    }
    write_all(1, b.p, b.len);
    sb_free(&b);
    p = fork();
    if (p == 0) _exit(0);
    if (p < 0) {
      err = errno;
    } else {
      int status = 0;
      while (waitpid(p, &status, 0) < 0 && errno == EINTR) {
      }
    }
    snprintf(row, sizeof row, "ROW I%d", err);
    out_line(row);
    out_line("DONE ok");
    return 0;
  }
  if (strcmp(def->id, "diagnostic_probe.memory") == 0) {
    /* Allocate and touch memory directly. RANDOMBLOB spends CPU generating
     * bytes, so a loaded machine can hit RLIMIT_CPU before memory.max; this
     * probe must isolate the memory cap from the CPU cap. The process is
     * expected to be OOM-killed while touching the pages. */
    struct sb b;
    size_t size = 300000000;
    volatile unsigned char *memory;
    size_t offset;
    sb_init(&b);
    if (sb_puts(&b, "COL ") != 0 || sb_puthex(&b, (const unsigned char *)"n", 1) != 0 || sb_putc(&b, '\n') != 0) {
      sb_free(&b);
      out_line("ERR sqlite");
      return 1;
    }
    write_all(1, b.p, b.len);
    sb_free(&b);
    memory = malloc(size);
    if (memory == NULL) {
      out_line("ROW I0");
      out_line("DONE ok");
      return 0;
    }
    /* A plain memset/free pair can be optimized away as a dead store. Touch
     * every page through a volatile pointer so the cgroup actually charges
     * the allocation. */
    for (offset = 0; offset < size; offset += 4096) memory[offset] = 0x5a;
    free(memory);
    out_line("ROW I300000000");
    out_line("DONE ok");
    return 0;
  }
  if (strcmp(def->id, "diagnostic_probe.syscalls") == 0) {
    size_t index;
    size_t count = sizeof forbidden_probe_names / sizeof forbidden_probe_names[0];
    struct sb b;
    sb_init(&b);
    if (sb_puts(&b, "COL ") != 0 || sb_puthex(&b, (const unsigned char *)"name", 4) != 0 || sb_putc(&b, '\n') != 0
      || sb_puts(&b, "COL ") != 0 || sb_puthex(&b, (const unsigned char *)"errno", 5) != 0 || sb_putc(&b, '\n') != 0) {
      sb_free(&b);
      out_line("ERR sqlite");
      return 1;
    }
    for (index = 0; index < count; index++) {
      const char *name = forbidden_probe_names[index];
      int value = forbidden_probe_errno(name);
      char num[32];
      snprintf(num, sizeof num, "I%d", value);
      if (sb_puts(&b, "ROW T") != 0 || sb_puthex(&b, (const unsigned char *)name, strlen(name)) != 0
        || sb_putc(&b, ' ') != 0 || sb_puts(&b, num) != 0 || sb_putc(&b, '\n') != 0) {
        sb_free(&b);
        out_line("ERR sqlite");
        return 1;
      }
    }
    if (sb_puts(&b, "DONE ok\n") != 0) {
      sb_free(&b);
      out_line("ERR sqlite");
      return 1;
    }
    write_all(1, b.p, b.len);
    sb_free(&b);
    return 0;
  }
  return reject_step();
}

/* Returns 0 after DONE ok, 1 after printing "ERR sqlite", 2 after "ERR rejected". */
static int handle_step(sqlite3 *db, char *line) {
  char *save = NULL;
  char *tok;
  char *id;
  char *row_limit_s;
  char *param_count_s;
  const dsh_sql_step_definition *def;
  unsigned long long row_limit = 0, param_count_u = 0;
  unsigned char *decoded[MAX_PARAMS];
  size_t decoded_len[MAX_PARAMS];
  long long ints[MAX_PARAMS];
  int is_null[MAX_PARAMS];
  int param_count;
  int i;
  sqlite3_stmt *stmt = NULL;

  memset(decoded, 0, sizeof decoded);
  memset(decoded_len, 0, sizeof decoded_len);
  memset(ints, 0, sizeof ints);
  memset(is_null, 0, sizeof is_null);

  tok = strtok_r(line, " ", &save);
  if (!tok || strcmp(tok, "STEP") != 0) return reject_step();
  id = strtok_r(NULL, " ", &save);
  row_limit_s = strtok_r(NULL, " ", &save);
  param_count_s = strtok_r(NULL, " ", &save);
  if (!id || !row_limit_s || !param_count_s) return reject_step();

  def = find_step(id);
  if (!def) return reject_step();

  if (parse_u64(row_limit_s, &row_limit) != 0 || row_limit > 1000000000ULL) return reject_step();
  if (parse_u64(param_count_s, &param_count_u) != 0 || param_count_u > MAX_PARAMS) return reject_step();
  if ((int)param_count_u != def->param_count) return reject_step();
  param_count = def->param_count;

  for (i = 0; i < param_count; i++) {
    char *pt = strtok_r(NULL, " ", &save);
    size_t hex_len;
    int kind;
    if (!pt) goto rejected;
    if (strcmp(pt, "n") == 0) {
      is_null[i] = 1;
      continue;
    }
    hex_len = strlen(pt);
    if (hex_len == 0 || (hex_len % 2) != 0 || hex_len / 2 > MAX_PARAM_BYTES) goto rejected;
    decoded[i] = (unsigned char *)malloc(hex_len / 2 + 1);
    if (!decoded[i]) goto rejected;
    if (decode_hex(pt, hex_len, decoded[i], &decoded_len[i]) != 0) goto rejected;
    kind = dsh_sql_param_kinds[def->param_kind_offset + i];
    if (kind == DSH_SQL_PARAM_INT) {
      if (parse_int64_bytes(decoded[i], decoded_len[i], &ints[i]) != 0) goto rejected;
    } else if (kind != DSH_SQL_PARAM_TEXT) {
      goto rejected;
    }
  }
  if (strtok_r(NULL, " ", &save) != NULL) goto rejected;

  if (def->special) {
    for (i = 0; i < param_count; i++) free(decoded[i]);
    return handle_special_step(db, def);
  }

  {
    int rc = sqlite3_prepare_v2(db, def->sql, -1, &stmt, NULL);
    if (rc != SQLITE_OK) {
      if (stmt) sqlite3_finalize(stmt);
      for (i = 0; i < param_count; i++) free(decoded[i]);
      out_line("ERR sqlite");
      return 1;
    }
  }

  for (i = 0; i < param_count; i++) {
    int idx = i + 1;
    int rc;
    if (is_null[i]) {
      rc = sqlite3_bind_null(stmt, idx);
    } else if (dsh_sql_param_kinds[def->param_kind_offset + i] == DSH_SQL_PARAM_INT) {
      rc = sqlite3_bind_int64(stmt, idx, ints[i]);
    } else {
      rc = sqlite3_bind_text(stmt, idx, (const char *)decoded[i], (int)decoded_len[i], SQLITE_TRANSIENT);
    }
    if (rc != SQLITE_OK) {
      sqlite3_finalize(stmt);
      for (int k = 0; k < param_count; k++) free(decoded[k]);
      out_line("ERR sqlite");
      return 1;
    }
  }
  {
    int rc = sqlite3_bind_int64(stmt, param_count + 1, (long long)row_limit);
    if (rc != SQLITE_OK) {
      sqlite3_finalize(stmt);
      for (i = 0; i < param_count; i++) free(decoded[i]);
      out_line("ERR sqlite");
      return 1;
    }
  }
  for (i = 0; i < param_count; i++) free(decoded[i]);

  {
    struct sb out;
    int ncol = sqlite3_column_count(stmt);
    int c;
    int rc;
    sb_init(&out);
    for (c = 0; c < ncol; c++) {
      const char *name = sqlite3_column_name(stmt, c);
      if (!name) name = "";
      sb_reset(&out);
      if (sb_puts(&out, "COL ") != 0 || sb_puthex(&out, (const unsigned char *)name, strlen(name)) != 0 || sb_putc(&out, '\n') != 0) {
        sb_free(&out);
        sqlite3_finalize(stmt);
        out_line("ERR sqlite");
        return 1;
      }
      write_all(1, out.p, out.len);
    }
    for (;;) {
      rc = sqlite3_step(stmt);
      if (rc == SQLITE_ROW) {
        sb_reset(&out);
        if (sb_puts(&out, "ROW") != 0) {
          sb_free(&out);
          sqlite3_finalize(stmt);
          out_line("ERR sqlite");
          return 1;
        }
        for (c = 0; c < ncol; c++) {
          if (sb_putc(&out, ' ') != 0 || append_cell(&out, stmt, c) != 0) {
            sb_free(&out);
            sqlite3_finalize(stmt);
            out_line("ERR sqlite");
            return 1;
          }
        }
        if (sb_putc(&out, '\n') != 0) {
          sb_free(&out);
          sqlite3_finalize(stmt);
          out_line("ERR sqlite");
          return 1;
        }
        write_all(1, out.p, out.len);
      } else if (rc == SQLITE_DONE) {
        out_line("DONE ok");
        break;
      } else {
        sb_free(&out);
        sqlite3_finalize(stmt);
        out_line("ERR sqlite");
        return 1;
      }
    }
    sb_free(&out);
    sqlite3_finalize(stmt);
    return 0;
  }

rejected:
  for (i = 0; i < param_count; i++) free(decoded[i]);
  return reject_step();
}

static int serve_loop(sqlite3 *db) {
  struct sb line;
  int exit_code = 0;
  sb_init(&line);
  for (;;) {
    int rc = read_line(&line);
    if (rc == 0) break; /* parent closed stdin */
    if (rc != 1) {
      out_line("ERR rejected");
      exit_code = 4;
      break;
    }
    if (strcmp(line.p, "QUIT") == 0) break;
    if (strncmp(line.p, "STEP ", 5) != 0) {
      out_line("ERR rejected");
      exit_code = 4;
      break;
    }
    rc = handle_step(db, line.p);
    if (rc == 1) {
      exit_code = 3;
      break;
    }
    if (rc == 2) {
      exit_code = 4;
      break;
    }
  }
  sb_free(&line);
  return exit_code;
}

/* ------------------------------------------------------------------ */
/* Entry point                                                        */
/* ------------------------------------------------------------------ */

int main(int argc, char **argv) {
  const char *db_path;
  const char *mode;
  int attest;
  int serve;
  size_t db_len;
  struct sb line;
  struct facts f;
  sqlite3 *db = NULL;
  int devnull_fd = -1;
  int rc;

  if (argc != 3) return 64;
  db_path = argv[1];
  mode = argv[2];
  attest = (strcmp(mode, "attest") == 0);
  serve = (strcmp(mode, "serve") == 0);
  if (!attest && !serve) return 64;
  db_len = strlen(db_path);
  if (db_path[0] != '/' || db_len < 2 || db_len > 3000) return 64;
  if (strchr(db_path, '\n') || strchr(db_path, '\r')) return 64;

  /* Only stdin/stdout are allowed descriptors; stderr is never inherited. */
  close(2);
  close_extra_fds();

  /* Unshare user/mount/network/IPC/PID namespaces and fork. The outer
   * supervisor reports the child's host PID, drops its own privileges and
   * reaps the child; the child (PID 1 in the new PID namespace) waits for the
   * parent to place it in the per-request cgroup and send START. */
  if (bootstrap_namespaces() != 0) {
    out_line("ERR setup");
    return 66;
  }

  sb_init(&line);
  rc = read_line(&line);
  if (rc != 1 || strcmp(line.p, "START") != 0) {
    sb_free(&line);
    return 65;
  }
  sb_free(&line);

  memset(&f, 0, sizeof f);
  if (setup_sandbox(db_path, attest, &f, &devnull_fd) != 0) {
    out_line("ERR setup");
    return 1;
  }

  /* Temporarily reserve fd 2 with the helper-owned /dev/null so SQLite's
   * files are opened on descriptors >= 3. The descriptor is released again
   * as soon as SQLite has opened the database, WAL and shm files. */
  if (dup2(devnull_fd, 2) < 0) {
    if (devnull_fd != 2) close(devnull_fd);
    out_line("ERR setup");
    return 1;
  }
  if (devnull_fd != 2) close(devnull_fd);
  rc = open_database(&f, &db);
  close(2);
  if (rc != 0) {
    out_line("ERR open");
    if (db) sqlite3_close(db);
    return (rc == -3) ? 1 : 2;
  }

  if (attest) {
    print_attestation(&f);
    sqlite3_close(db);
    return 0;
  }

  out_line("READY");
  rc = serve_loop(db);
  sqlite3_close(db);
  return rc;
}
