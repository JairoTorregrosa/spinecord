// Wi-Fi, mDNS and TCP, in one task on core 0.
#include <ESPmDNS.h>
#include <WiFi.h>
#include <fcntl.h>
#include <lwip/sockets.h>

#include "board.h"

namespace board::net {
namespace {
using namespace sc;

constexpr uint16_t kPort = 8770;
constexpr uint32_t kRejoinMs = 15000;  // the library gives up after some refusals, a router that restarts among them
constexpr uint32_t kUnreadMs = 300;  // a client that does not take a line for this long is closed

struct Client {
  int fd = -1;
  bool gone = false;  // the other side closed it, and the core was told
  LineAssembler lines;
} clients[kMaxConns];

std::atomic<bool> closing[kMaxConns];
std::atomic<bool> restarting{false};
std::atomic<Wifi> state{Wifi::Off};
std::atomic<uint32_t> address{0};
Provision current{}, next{};
int listener = -1;
bool named = false;
uint32_t asked_ms = 0;  // when the network was last asked for, or last there

void leave() {
  if (listener >= 0) lwip_close(listener);
  listener = -1;
  if (named) MDNS.end();
  named = false;
  if (WiFi.getMode() != WIFI_MODE_NULL) WiFi.disconnect(true);
  state = Wifi::Off;
}

void join() {
  if (!current.ssid[0]) return;
  WiFi.persistent(false);
  WiFi.setHostname(current.name);
  if (!WiFi.mode(WIFI_STA)) die("the radio does not start");
  WiFi.setSleep(false);  // power saving would hold packets back for 100 ms and more
  WiFi.setAutoReconnect(true);
  WiFi.begin(current.ssid, current.password[0] ? current.password : nullptr);
  state = Wifi::Joining;
  asked_ms = millis();

  listener = lwip_socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  sockaddr_in at{};
  at.sin_family = AF_INET;
  at.sin_port = htons(kPort);
  at.sin_addr.s_addr = htonl(INADDR_ANY);
  const int yes = 1;
  lwip_setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);
  if (listener < 0 || lwip_bind(listener, reinterpret_cast<sockaddr*>(&at), sizeof at) != 0 || lwip_listen(listener, 2) != 0)
    die("TCP does not listen");
  lwip_fcntl(listener, F_SETFL, O_NONBLOCK);
}

void watchWifi() {
  if (!current.ssid[0]) return;
  const bool on = WiFi.status() == WL_CONNECTED;
  if (on) address = static_cast<uint32_t>(WiFi.localIP());
  state = on ? Wifi::On : Wifi::Joining;
  if (on) asked_ms = millis();
  if (millis() - asked_ms > kRejoinMs) asked_ms = millis(), WiFi.reconnect();
  if (on && !named && MDNS.begin(current.name)) named = MDNS.addService("spinecord", "tcp", kPort);
}

/** The other side is gone: the core answers with close(), which frees the slot. */
void lost(int conn) {
  if (clients[conn].gone) return;
  clients[conn].gone = true;
  fromNet.post(Event::Closed, conn, "", 0, portMAX_DELAY);
}

void welcome() {
  const int fd = lwip_accept(listener, nullptr, nullptr);
  if (fd < 0) return;
  for (int i = 1; i < kMaxConns; i++) {
    if (clients[i].fd >= 0) continue;
    const int yes = 1;
    lwip_setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof yes);
    lwip_fcntl(fd, F_SETFL, O_NONBLOCK);
    clients[i].fd = fd;
    clients[i].gone = false;
    clients[i].lines.reset();
    fromNet.post(Event::Connect, i, "", 0, portMAX_DELAY);
    return;
  }
  lwip_close(fd);
}

void receive(int conn) {
  char in[512];
  const int n = lwip_recv(clients[conn].fd, in, sizeof in, 0);
  if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return;
  if (n <= 0) return lost(conn);
  clients[conn].lines.feed(
      in, static_cast<size_t>(n),
      [conn](const char* line, size_t len) { fromNet.post(Event::Line, conn, line, len, portMAX_DELAY); },
      [conn] { fromNet.post(Event::TooLong, conn, "", 0, portMAX_DELAY); });
}

void deliver(int conn, const char* data, size_t n) {
  const uint32_t since = millis();
  for (size_t sent = 0; sent < n;) {
    if (clients[conn].fd < 0 || clients[conn].gone) return;
    const int k = lwip_send(clients[conn].fd, data + sent, n - sent, MSG_DONTWAIT);
    if (k > 0) {
      sent += static_cast<size_t>(k);
      continue;
    }
    if (k == 0 || (errno != EAGAIN && errno != EWOULDBLOCK) || millis() - since > kUnreadMs) return lost(conn);
    vTaskDelay(1);
  }
}

void run(void*) {
  join();
  for (;;) {
    if (listener < 0) vTaskDelay(pdMS_TO_TICKS(20));
    else watchWifi();

    // a close asked for before the queue is emptied has all its lines in it
    bool close[kMaxConns];
    for (int i = 1; i < kMaxConns; i++) close[i] = closing[i];
    const bool again = restarting;
    Header h;
    char* line;
    for (int n; (n = toNet.take(&h, &line)) >= 0;) {
      line[n] = '\n';
      deliver(h.conn, line, static_cast<size_t>(n) + 1);
    }
    for (int i = 1; i < kMaxConns; i++) {
      if (!close[i]) continue;
      lwip_shutdown(clients[i].fd, SHUT_WR);
      lwip_close(clients[i].fd);
      clients[i].fd = -1;
      closing[i] = false;
    }
    if (again) {
      leave();
      current = next;
      restarting = false;
      join();
      continue;
    }
    if (listener < 0) continue;

    fd_set reads;
    FD_ZERO(&reads);
    FD_SET(listener, &reads);
    int top = listener;
    for (int i = 1; i < kMaxConns; i++) {
      if (clients[i].fd < 0 || clients[i].gone) continue;
      FD_SET(clients[i].fd, &reads);
      top = max(top, clients[i].fd);
    }
    timeval wait = {0, 2000};
    if (lwip_select(top + 1, &reads, nullptr, nullptr, &wait) <= 0) continue;
    for (int i = 1; i < kMaxConns; i++)
      if (clients[i].fd >= 0 && !clients[i].gone && FD_ISSET(clients[i].fd, &reads)) receive(i);
    if (FD_ISSET(listener, &reads)) welcome();
  }
}
}  // namespace

void start(const Provision& p) {
  current = p;
  if (xTaskCreatePinnedToCore(run, "net", 8192, nullptr, 5, nullptr, 0) != pdPASS) die("no memory for the network task");
}

void restart(const Provision& p) {
  next = p;
  restarting = true;
}

void close(int conn) { closing[conn] = true; }

Wifi wifi(char ip[16]) {
  const Wifi now = state;
  if (now == Wifi::On) {
    const uint32_t a = address;  // in network order: the first number is the lowest byte
    snprintf(ip, 16, "%u.%u.%u.%u", static_cast<unsigned>(a & 255), static_cast<unsigned>(a >> 8 & 255),
             static_cast<unsigned>(a >> 16 & 255), static_cast<unsigned>(a >> 24));
  }
  return now;
}

}  // namespace board::net
