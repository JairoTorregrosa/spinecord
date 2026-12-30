// Sockets of a network that is the test. The names a computer's own headers may have are replaced, not redefined.
#pragma once
#include <Arduino.h>
#include <sys/time.h>

#include <set>
#undef FD_ZERO
#undef FD_SET
#undef FD_ISSET
#define fd_set sim_fd_set
#define sockaddr sim_sockaddr
#define sockaddr_in sim_sockaddr_in
#ifndef F_SETFL
#define F_SETFL 4
#endif
#ifndef O_NONBLOCK
#define O_NONBLOCK 0x4000
#endif
#undef AF_INET
#undef SOCK_STREAM
#undef IPPROTO_TCP
#undef SOL_SOCKET
#undef SO_REUSEADDR
#undef INADDR_ANY
#undef TCP_NODELAY
#undef MSG_DONTWAIT
#undef SHUT_WR
#undef htons
#undef htonl
enum { AF_INET = 2, SOCK_STREAM = 1, IPPROTO_TCP = 6, SOL_SOCKET = 1, SO_REUSEADDR = 4, INADDR_ANY = 0 };
enum { TCP_NODELAY = 1, MSG_DONTWAIT = 8, SHUT_WR = 1 };
#define htons(x) (x)
#define htonl(x) (x)
struct sim_fd_set {
  std::set<int> fds;
};
#define FD_ZERO(s) (s)->fds.clear()
#define FD_SET(fd, s) (s)->fds.insert(fd)
#define FD_ISSET(fd, s) ((s)->fds.count(fd) != 0)
struct sim_sockaddr {};
struct sim_sockaddr_in {
  int sin_family, sin_port;
  struct {
    uint32_t s_addr;
  } sin_addr;
};

inline sim::Socket& simSocket(int fd) {
  const auto at = sim::sockets.find(fd);
  if (at == sim::sockets.end() || !at->second.open) sim::fatal("a call on a socket that is not open");
  return at->second;
}
inline int simNewSocket() {
  static int next = 54;
  sim::sockets[next];
  return next++;
}
inline int lwip_socket(int, int, int) { return simNewSocket(); }
inline int lwip_setsockopt(int fd, int, int, const void*, size_t) { return simSocket(fd), 0; }
inline int lwip_fcntl(int fd, int, int) { return simSocket(fd), 0; }
inline int lwip_bind(int fd, const sim_sockaddr* at, size_t) {
  simSocket(fd).port = reinterpret_cast<const sim_sockaddr_in*>(at)->sin_port;
  return 0;
}
inline int lwip_listen(int fd, int) {
  simSocket(fd).listener = true;
  return 0;
}
inline int lwip_accept(int fd, sim_sockaddr*, void*) {
  sim::Socket& s = simSocket(fd);
  if (s.backlog.empty()) return errno = EAGAIN, -1;
  const int client = s.backlog.front();
  s.backlog.pop_front();
  return client;
}
inline int lwip_recv(int fd, void* out, size_t n, int) {
  sim::Socket& s = simSocket(fd);
  if (s.in.empty()) return s.peer_closed ? 0 : (errno = EAGAIN, -1);
  n = std::min(n, s.in.size());
  memcpy(out, s.in.data(), n);
  s.in.erase(0, n);
  return static_cast<int>(n);
}
/** At most 100 bytes at once: a line leaves in pieces. */
inline int lwip_send(int fd, const void* data, size_t n, int) {
  sim::Socket& s = simSocket(fd);
  if (s.peer_closed) return errno = ECONNRESET, -1;
  if (s.full) return errno = EAGAIN, -1;
  n = std::min<size_t>(n, 100);
  s.out.append(static_cast<const char*>(data), n);
  return static_cast<int>(n);
}
inline int lwip_shutdown(int fd, int) {
  simSocket(fd).shut = true;
  return 0;
}
inline int lwip_close(int fd) {
  simSocket(fd).open = false;
  return 0;
}
inline int lwip_select(int, sim_fd_set* reads, void*, void*, timeval* wait) {
  const auto ready = [&] {
    sim_fd_set now;
    for (const int fd : reads->fds) {
      const sim::Socket& s = simSocket(fd);
      if (!s.backlog.empty() || !s.in.empty() || s.peer_closed) now.fds.insert(fd);
    }
    return now;
  };
  sim_fd_set now = ready();
  if (now.fds.empty()) sim::sleepMs(static_cast<uint32_t>(wait->tv_usec / 1000)), now = ready();
  *reads = now;
  return static_cast<int>(now.fds.size());
}
