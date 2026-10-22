#include <netdb.h>
#include <string.h>
#include <unistd.h>

extern int __real_getaddrinfo(const char *, const char *, const struct addrinfo *, struct addrinfo **);

/* Test executable only: delay one OS lookup so event-loop responsiveness is observable. */
int __wrap_getaddrinfo(const char *hostname, const char *service, const struct addrinfo *hints, struct addrinfo **result) {
  if (hostname && (strcmp(hostname,"dsh-delayed-control.invalid") == 0 || strcmp(hostname,"dsh-long-control.invalid") == 0)) {
    usleep(strcmp(hostname,"dsh-long-control.invalid") == 0 ? 1500000 : 200000);
    hostname = "127.0.0.1";
  }
  return __real_getaddrinfo(hostname,service,hints,result);
}
