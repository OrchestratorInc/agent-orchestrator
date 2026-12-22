#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#ifdef __APPLE__
#define WRAP(name) observe_##name
#define NEXT(name) name
#define HOOK(name) \
    __attribute__((used,section("__DATA,__interpose"))) \
    static const struct { const void *observer; const void *callee; } pair_##name = { \
        (const void *)&WRAP(name), (const void *)&name \
    };
#else
#define WRAP(name) name
#define NEXT(name) ((__typeof__(&name))dlsym(RTLD_NEXT, #name))
#define HOOK(name)
#endif

static void event(const char *action) {
    int saved = errno;
    const char *path = getenv("AO_OBSERVATION_LOG");
    if (path && *path == '/') {
        int fd = open(path, O_APPEND | O_WRONLY | O_CLOEXEC | O_NOFOLLOW);
        if (fd >= 0) {
#ifdef __APPLE__
            const char *name = getprogname();
#else
            const char *name = program_invocation_short_name;
#endif
            char line[192];
            int size = snprintf(line, sizeof(line), "%ld\t%.80s\t%s\n",
                                (long)getpid(), name ? name : "child", action);
            if (size > 0 && size < (int)sizeof(line)) {
                ssize_t n = write(fd, line, (size_t)size);
                (void)n;
            }
            close(fd);
        }
    }
    errno = saved;
}

__attribute__((constructor)) static void loaded(void) {
    event("attached");
}

static int local6(const struct in6_addr *address) {
    return IN6_IS_ADDR_LOOPBACK(address) ||
           (IN6_IS_ADDR_V4MAPPED(address) && address->s6_addr[12] == 127);
}

static int allow_name(const char *node) {
    struct in_addr a;
    struct in6_addr b;
    if (!node) return 1;
    if (inet_pton(AF_INET, node, &a) == 1 && (ntohl(a.s_addr) >> 24) == 127) return 1;
    if (inet_pton(AF_INET6, node, &b) == 1 && local6(&b)) return 1;
    event("deny-lookup");
    return 0;
}

static int allow_address(const struct sockaddr *address, socklen_t length, const char *action) {
    if (!address || length < sizeof(address->sa_family)) return 1;
    int loopback;
    switch (address->sa_family) {
        case AF_INET:
            loopback = length >= sizeof(struct sockaddr_in) &&
                       (ntohl(((const struct sockaddr_in *)address)->sin_addr.s_addr) >> 24) == 127;
            break;
        case AF_INET6:
            loopback = length >= sizeof(struct sockaddr_in6) &&
                       local6(&((const struct sockaddr_in6 *)address)->sin6_addr);
            break;
        default:
            return 1;
    }
    if (loopback) {
        event("loopback");
        return 1;
    }
    event(action);
    errno = EPERM;
    return 0;
}

int WRAP(getaddrinfo)(const char *node, const char *service,
                       const struct addrinfo *hints, struct addrinfo **result) {
    if (!allow_name(node)) return EAI_NONAME;
    return NEXT(getaddrinfo)(node, service, hints, result);
}
HOOK(getaddrinfo)

struct hostent *WRAP(gethostbyname)(const char *name) {
    if (!allow_name(name)) {
        h_errno = HOST_NOT_FOUND;
        return NULL;
    }
    return NEXT(gethostbyname)(name);
}
HOOK(gethostbyname)

struct hostent *WRAP(gethostbyname2)(const char *name, int family) {
    if (!allow_name(name)) {
        h_errno = HOST_NOT_FOUND;
        return NULL;
    }
    return NEXT(gethostbyname2)(name, family);
}
HOOK(gethostbyname2)

int WRAP(connect)(int fd, const struct sockaddr *address, socklen_t length) {
    if (!allow_address(address, length, "deny-connect")) return -1;
    return NEXT(connect)(fd, address, length);
}
HOOK(connect)

ssize_t WRAP(sendto)(int fd, const void *buffer, size_t size, int flags,
                     const struct sockaddr *address, socklen_t length) {
    if (!allow_address(address, length, "deny-sendto")) return -1;
    return NEXT(sendto)(fd, buffer, size, flags, address, length);
}
HOOK(sendto)

ssize_t WRAP(sendmsg)(int fd, const struct msghdr *message, int flags) {
    if (message && !allow_address(message->msg_name, message->msg_namelen, "deny-sendmsg")) return -1;
    return NEXT(sendmsg)(fd, message, flags);
}
HOOK(sendmsg)

#ifdef __APPLE__
int WRAP(connectx)(int fd, const sa_endpoints_t *endpoints, sae_associd_t id, unsigned int flags,
                   const struct iovec *iov, unsigned int count, size_t *length, sae_connid_t *connection) {
    if (endpoints && !allow_address(endpoints->sae_dstaddr, endpoints->sae_dstaddrlen, "deny-connectx")) return -1;
    return NEXT(connectx)(fd, endpoints, id, flags, iov, count, length, connection);
}
HOOK(connectx)
#else
int WRAP(sendmmsg)(int fd, struct mmsghdr *messages, unsigned int count, int flags) {
    for (unsigned int i = 0; i < count; i++) {
        const struct msghdr *message = &messages[i].msg_hdr;
        if (!allow_address(message->msg_name, message->msg_namelen, "deny-sendmmsg")) return -1;
    }
    return NEXT(sendmmsg)(fd, messages, count, flags);
}
#endif
