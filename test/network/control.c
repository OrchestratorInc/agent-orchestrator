#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    struct addrinfo hints = {.ai_flags = AI_NUMERICHOST}, *result = NULL;
    if (getaddrinfo("control.invalid", "443", &hints, &result) != EAI_NONAME) return 2;
    struct sockaddr_in target = {.sin_family = AF_INET, .sin_port = htons(443)};
    if (inet_pton(AF_INET, "192.0.2.1", &target.sin_addr) != 1) return 3;
    if (connect(-1, (struct sockaddr *)&target, sizeof(target)) != -1 || errno != EPERM) return 4;
    if (sendto(-1, "", 0, 0, (struct sockaddr *)&target, sizeof(target)) != -1 || errno != EPERM) return 5;
    target.sin_port = htons((uint16_t)atoi(argv[1]));
    target.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0 || connect(fd, (struct sockaddr *)&target, sizeof(target)) != 0) return 6;
    return close(fd);
}
