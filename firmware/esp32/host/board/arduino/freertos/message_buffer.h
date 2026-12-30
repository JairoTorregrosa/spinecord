#pragma once
#include <Arduino.h>
struct SimMessages {
  size_t capacity, used;
  std::deque<std::string> items;
};
using MessageBufferHandle_t = SimMessages*;
inline MessageBufferHandle_t xMessageBufferCreate(size_t capacity) { return new SimMessages{capacity, 0, {}}; }
inline size_t xMessageBufferSend(MessageBufferHandle_t b, const void* data, size_t n, TickType_t wait) {
  // a message takes four bytes more than its own
  while (b->used + n + 4 > b->capacity) {
    if (wait == 0) return 0;
    sim::sleepMs(1);
  }
  b->items.emplace_back(static_cast<const char*>(data), n);
  b->used += n + 4;
  return n;
}
inline size_t xMessageBufferReceive(MessageBufferHandle_t b, void* out, size_t room, TickType_t) {
  if (b->items.empty()) return 0;
  const std::string item = b->items.front();
  if (item.size() > room) sim::fatal("a message longer than its reader's room");
  memcpy(out, item.data(), item.size());
  b->items.pop_front();
  b->used -= item.size() + 4;
  return item.size();
}
