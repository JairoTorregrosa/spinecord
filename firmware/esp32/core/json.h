// Strict JSON (RFC 8259) in place, without a heap: a tokenizer into a fixed arena and a writer into a fixed buffer.
#pragma once
#include <cstddef>
#include <cstdint>

namespace sc {

constexpr size_t kMaxLineIn = 2048;
constexpr size_t kMaxLineOut = 4096;
constexpr int kMaxDepth = 16;

class Json {
 public:
  enum class Type : uint8_t { Null, False, True, Number, String, Array, Object };
  /** An index into the arena; `none` answers every question with "no". */
  using Ref = int;
  static constexpr Ref none = -1;

  /** False when `text` is not one JSON value, or nests deeper than kMaxDepth. Keeps a pointer to `text`. */
  bool parse(const char* text, size_t len);

  Ref root() const { return 0; }
  bool is(Ref r, Type t) const { return r != none && nodes_[r].type == t; }
  bool isBool(Ref r) const { return is(r, Type::True) || is(r, Type::False); }
  int size(Ref r) const { return r == none ? 0 : nodes_[r].children; }
  /** The first child: an array's first item, an object's first key (its value follows with next()). */
  Ref first(Ref r) const { return r != none && nodes_[r].children > 0 ? r + 1 : none; }
  /** What follows this node and all it holds. The caller counts with size(). */
  Ref next(Ref r) const { return nodes_[r].next; }
  /** The value of a key; the last one when a key repeats. */
  Ref get(Ref object, const char* key) const;
  double number(Ref r) const;
  bool isInteger(Ref r, int64_t lo, int64_t hi, int64_t* out) const;
  bool equals(Ref r, const char* s) const;
  /** Decodes a string. False when it is not a string or does not fit (`cap` counts the final NUL). */
  bool string(Ref r, char* out, size_t cap) const;

 private:
  struct Node {
    uint16_t start, end;  // the text of the value; of a string, without its quotes
    uint16_t next;
    uint16_t children;    // items of an array, pairs of an object
    Type type;
  };
  bool value(int depth);
  bool stringToken();
  bool numberToken();
  bool word(const char* w, Type t);
  void space();
  int add(Type t);

  // every value but the outermost needs at least two characters (itself and a separator or a quote)
  static constexpr int kNodes = kMaxLineIn / 2 + 2;
  Node nodes_[kNodes];
  int count_ = 0;
  const char* s_ = nullptr;
  size_t len_ = 0, i_ = 0;
};

/** Writes one JSON line. Text that does not fit sets overflow() and is dropped. */
class Writer {
 public:
  void reset() { n_ = 0, over_ = false, comma_ = false; }
  Writer& open(char bracket);
  Writer& close(char bracket);
  Writer& key(const char* k);
  Writer& str(const char* s);
  /** At most 2 decimals; null for a value that is not finite. */
  Writer& num(double v);
  Writer& integer(int64_t v);
  Writer& boolean(bool v);
  Writer& null();
  bool overflow() const { return over_; }
  const char* data() const { return buf_; }
  size_t size() const { return n_; }

 private:
  void put(char c);
  void text(const char* s);
  void value();
  char buf_[kMaxLineOut];
  size_t n_ = 0;
  bool over_ = false, comma_ = false;
};

/** Turns bytes into lines: calls line(text, length) for each, and tooLong() once for a line over the limit. */
class LineAssembler {
 public:
  template <class Line, class TooLong>
  void feed(const char* data, size_t len, Line line, TooLong tooLong) {
    for (size_t i = 0; i < len; i++) {
      const char c = data[i];
      if (c == '\n') {
        if (skipping_) skipping_ = false;
        else if (n_ > 0) line(static_cast<const char*>(buf_), n_);
        n_ = 0;
      } else if (skipping_) {
        continue;
      } else if (n_ == kMaxLineIn) {
        skipping_ = true;
        n_ = 0;
        tooLong();
      } else {
        buf_[n_++] = c;
      }
    }
  }
  void reset() { n_ = 0, skipping_ = false; }

 private:
  char buf_[kMaxLineIn];
  size_t n_ = 0;
  bool skipping_ = false;
};

}  // namespace sc
