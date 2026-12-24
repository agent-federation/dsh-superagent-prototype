/*
 * Host-built static bootstrap for a Worker execution container.
 *
 * It runs before any image code: the container's entrypoint is this binary, mounted
 * read-only from the host. It waits for exactly one framed release line on the host-held
 * FIFO, verifies every field in constant time, optionally verifies the per-Assignment
 * capability written by the host into /tmp/dsh-capability (after the release line, before
 * Worker code), acknowledges, and then stays alive so the Worker can run through
 * `docker exec`. EOF, a partial line, a bad nonce, a missing/invalid capability or the
 * watchdog exit without ever running Worker code.
 */
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/types.h>

#define MAX_LINE 512

static volatile sig_atomic_t timed_out = 0;

static void on_alarm(int signal_number) {
  (void)signal_number;
  timed_out = 1;
}

/* Compares two equal-length buffers without an early exit. */
static int constant_time_equal(const char *left, const char *right, size_t length) {
  unsigned char difference = 0;
  for (size_t index = 0; index < length; index++) difference |= (unsigned char)(left[index] ^ right[index]);
  return difference == 0;
}


/* Probe mode: the host runs this same digest-pinned binary inside the started
 * container to attest what the Worker will actually see. It prints kernel facts
 * only, in a line format the host parses; it never reads Assignment code. */
static int probe_mode(const char *target) {
  struct stat status;
  if (stat(target, &status) != 0) return 20;
  printf("TARGETDEV=%llu\n", (unsigned long long)status.st_dev);
  printf("TARGETINO=%llu\n", (unsigned long long)status.st_ino);
  printf("UID=%d\nGID=%d\n", (int)getuid(), (int)getgid());
  FILE *file = fopen("/proc/self/status", "r");
  char line[1024];
  if (file != NULL) {
    while (fgets(line, sizeof(line), file) != NULL) {
      if (strncmp(line, "CapEff:", 7) == 0) printf("CAPEFF=%s", line + 7);
    }
    fclose(file);
  }
  printf("IFACES=");
  file = fopen("/proc/net/dev", "r");
  int first = 1;
  if (file != NULL) {
    while (fgets(line, sizeof(line), file) != NULL) {
      char *colon = strchr(line, ':');
      if (colon == NULL) continue;
      *colon = '\0';
      char *name = line;
      while (*name == ' ') name++;
      printf("%s%s", first ? "" : ",", name);
      first = 0;
    }
    fclose(file);
  }
  printf("\nUIDMAP_BEGIN\n");
  file = fopen("/proc/self/uid_map", "r");
  if (file != NULL) { while (fgets(line, sizeof(line), file) != NULL) fputs(line, stdout); fclose(file); }
  printf("UIDMAP_END\nMOUNTINFO_BEGIN\n");
  file = fopen("/proc/self/mountinfo", "r");
  if (file != NULL) { while (fgets(line, sizeof(line), file) != NULL) fputs(line, stdout); fclose(file); }
  printf("MOUNTINFO_END\n");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "--probe") == 0) return probe_mode(argv[2]);
  /* fifo ticket assignment generation nonce timeout [capability-path] */
  if (argc != 7 && argc != 8) return 2;
  const char *fifo = argv[1], *ticket = argv[2], *assignment = argv[3], *generation = argv[4], *nonce = argv[5];
  long timeout = strtol(argv[6], NULL, 10);
  if (timeout <= 0 || timeout > 3600) return 2;
  struct sigaction action;
  memset(&action, 0, sizeof(action));
  action.sa_handler = on_alarm;
  sigemptyset(&action.sa_mask);
  action.sa_flags = 0; /* no SA_RESTART: a blocked read returns EINTR when the watchdog fires */
  sigaction(SIGALRM, &action, NULL);
  alarm((unsigned int)timeout);
  int descriptor = open(fifo, O_RDONLY);
  if (descriptor < 0) return (errno == EINTR && timed_out) ? 5 : 3;
  char line[MAX_LINE];
  size_t used = 0;
  int complete = 0;
  while (!timed_out && used < sizeof(line) - 1) {
    ssize_t read_bytes = read(descriptor, line + used, sizeof(line) - 1 - used);
    if (read_bytes < 0) {
      if (errno == EINTR) {
        if (timed_out) break;
        continue;
      }
      return 4;
    }
    if (read_bytes == 0) break;
    used += (size_t)read_bytes;
    if (memchr(line, '\n', used) != NULL) { complete = 1; break; }
  }
  line[used] = '\0';
  if (timed_out) return 5;
  if (!complete) return 6;
  char expected[MAX_LINE];
  int length = snprintf(expected, sizeof(expected), "RELEASE %s %s %s %s\n", ticket, assignment, generation, nonce);
  if (length <= 0 || (size_t)length >= sizeof(expected) || used != (size_t)length) return 7;
  if (!constant_time_equal(line, expected, (size_t)length)) return 8;
  /* The host writes the capability after attestation and before the release line; verify it
   * now, after consuming the release line and before any Worker code can run. */
  if (argc == 8) {
    const char *capability = argv[7];
    struct stat cap;
    if (lstat(capability, &cap) != 0) return 12;
    if (!S_ISREG(cap.st_mode)) return 12;
    if (cap.st_uid != geteuid()) return 13;
    if ((cap.st_mode & 0777) != 0400) return 13;
    if (cap.st_size <= 0) return 14;
  }
  const char acknowledgement[] = "RELEASED\n";
  if (write(STDOUT_FILENO, acknowledgement, sizeof(acknowledgement) - 1) < 0) return 9;
  for (;;) pause();
}
