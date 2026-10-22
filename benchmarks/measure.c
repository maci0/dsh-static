#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/* Fork from this small process so the Python launcher's RSS cannot set the child's peak. */
int main(int argc, char **argv) {
  if (argc < 3) return 125;
  sigset_t blocked, original;
  sigemptyset(&blocked);
  sigaddset(&blocked, SIGTERM);
  if (sigprocmask(SIG_BLOCK, &blocked, &original)) return 125;
  pid_t child = fork();
  if (child < 0) return 125;
  if (!child) {
    sigprocmask(SIG_SETMASK, &original, NULL);
    execvp(argv[2], argv + 2);
    perror("benchmark exec");
    _exit(127);
  }
  int status;
  struct rusage usage;
  for (;;) {
    pid_t result = wait4(child, &status, WNOHANG, &usage);
    if (result == child) break;
    if (result < 0 && errno != EINTR) return 125;
    struct timespec interval = {0, 10000000};
    if (sigtimedwait(&blocked, NULL, &interval) == SIGTERM) kill(child, SIGKILL);
  }
  FILE *output = fopen(argv[1], "w");
  if (!output) return 125;
  double cpu = 1000.0 * (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) +
    (usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1000.0;
  fprintf(output, "{\"cpuMs\":%.6f,\"peakRssKiB\":%ld}\n", cpu, usage.ru_maxrss);
  if (fclose(output)) return 125;
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
