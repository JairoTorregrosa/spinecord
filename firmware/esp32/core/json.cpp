#include "json.h"

#include <cmath>
#include <cstring>

namespace sc {
namespace {
bool digit(char c) { return c >= '0' && c <= '9'; }
int hex(char c) {
  if (digit(c)) return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}
}  // namespace

bool Json::parse(const char* text, size_t len) {
  s_ = text, len_ = len, i_ = 0, count_ = 0;
  if (len > kMaxLineIn) return false;
  space();
  if (!value(0)) return false;
  space();
  return i_ == len_;
}

void Json::space() {
  while (i_ < len_ && (s_[i_] == ' ' || s_[i_] == '\t' || s_[i_] == '\r' || s_[i_] == '\n')) i_++;
}

int Json::add(Type t) {
  if (count_ == kNodes) return -1;
  nodes_[count_] = {static_cast<uint16_t>(i_), 0, 0, 0, t};
  return count_++;
}

bool Json::word(const char* w, Type t) {
  const size_t n = strlen(w);
  if (len_ - i_ < n || memcmp(s_ + i_, w, n) != 0) return false;
  const int at = add(t);
  if (at < 0) return false;
  i_ += n;
  nodes_[at].end = static_cast<uint16_t>(i_);
  nodes_[at].next = static_cast<uint16_t>(count_);
  return true;
}

bool Json::numberToken() {
  const int at = add(Type::Number);
  if (at < 0) return false;
  if (s_[i_] == '-') i_++;
  if (i_ == len_ || !digit(s_[i_])) return false;
  if (s_[i_] == '0') i_++;
  else
    while (i_ < len_ && digit(s_[i_])) i_++;
  if (i_ < len_ && s_[i_] == '.') {
    i_++;
    if (i_ == len_ || !digit(s_[i_])) return false;
    while (i_ < len_ && digit(s_[i_])) i_++;
  }
  if (i_ < len_ && (s_[i_] == 'e' || s_[i_] == 'E')) {
    i_++;
    if (i_ < len_ && (s_[i_] == '+' || s_[i_] == '-')) i_++;
    if (i_ == len_ || !digit(s_[i_])) return false;
    while (i_ < len_ && digit(s_[i_])) i_++;
  }
  nodes_[at].end = static_cast<uint16_t>(i_);
  nodes_[at].next = static_cast<uint16_t>(count_);
  return true;
}

bool Json::stringToken() {
  if (i_ == len_ || s_[i_] != '"') return false;
  i_++;
  const int at = add(Type::String);
  if (at < 0) return false;
  while (i_ < len_ && s_[i_] != '"') {
    if (static_cast<unsigned char>(s_[i_]) < 0x20) return false;
    if (s_[i_] == '\\') {
      if (++i_ == len_) return false;
      if (s_[i_] == 'u') {
        if (len_ - i_ < 5) return false;
        for (int k = 1; k <= 4; k++)
          if (hex(s_[i_ + k]) < 0) return false;
        i_ += 4;
      } else if (!strchr("\"\\/bfnrt", s_[i_]) || s_[i_] == '\0') {
        return false;
      }
    }
    i_++;
  }
  if (i_ == len_) return false;
  nodes_[at].end = static_cast<uint16_t>(i_);
  nodes_[at].next = static_cast<uint16_t>(count_);
  i_++;
  return true;
}

bool Json::value(int depth) {
  if (i_ == len_) return false;
  const char c = s_[i_];
  if (c == '"') return stringToken();
  if (c == '-' || digit(c)) return numberToken();
  if (c == 't') return word("true", Type::True);
  if (c == 'f') return word("false", Type::False);
  if (c == 'n') return word("null", Type::Null);
  if (c != '{' && c != '[') return false;
  if (depth == kMaxDepth) return false;
  const bool object = c == '{';
  const char last = object ? '}' : ']';
  const int at = add(object ? Type::Object : Type::Array);
  if (at < 0) return false;
  i_++;
  space();
  if (i_ < len_ && s_[i_] == last) {
    i_++;
  } else {
    for (;;) {
      space();
      if (object) {
        if (!stringToken()) return false;
        space();
        if (i_ == len_ || s_[i_] != ':') return false;
        i_++;
        space();
      }
      if (!value(depth + 1)) return false;
      nodes_[at].children++;
      space();
      if (i_ == len_) return false;
      const char d = s_[i_++];
      if (d == last) break;
      if (d != ',') return false;
    }
  }
  nodes_[at].end = static_cast<uint16_t>(i_);
  nodes_[at].next = static_cast<uint16_t>(count_);
  return true;
}

Json::Ref Json::get(Ref object, const char* key) const {
  if (!is(object, Type::Object)) return none;
  Ref found = none;
  Ref k = first(object);
  for (int i = 0; i < size(object); i++) {
    const Ref v = next(k);
    if (equals(k, key)) found = v;
    k = next(v);
  }
  return found;
}

double Json::number(Ref r) const {
  if (!is(r, Type::Number)) return NAN;
  size_t i = nodes_[r].start;
  const size_t end = nodes_[r].end;
  const bool negative = s_[i] == '-';
  if (negative) i++;
  double m = 0;
  int scale = 0;
  for (; i < end && digit(s_[i]); i++) m = m * 10 + (s_[i] - '0');
  if (i < end && s_[i] == '.')
    for (i++; i < end && digit(s_[i]); i++) m = m * 10 + (s_[i] - '0'), scale--;
  if (i < end) {
    i++;
    const bool down = s_[i] == '-';
    if (down || s_[i] == '+') i++;
    int e = 0;
    for (; i < end; i++)
      if (e < 10000) e = e * 10 + (s_[i] - '0');
    scale += down ? -e : e;
  }
  // a division by a power of ten that a double holds exactly keeps 0.1 the nearest double to 0.1
  const double v = scale < 0 ? m / pow(10.0, -scale) : m * pow(10.0, scale);
  return negative ? -v : v;
}

bool Json::isInteger(Ref r, int64_t lo, int64_t hi, int64_t* out) const {
  const double v = number(r);
  if (!std::isfinite(v) || v != floor(v) || v < static_cast<double>(lo) || v > static_cast<double>(hi)) return false;
  *out = static_cast<int64_t>(v);
  return true;
}

bool Json::equals(Ref r, const char* s) const {
  char text[48];
  return string(r, text, sizeof text) && strcmp(text, s) == 0;
}

bool Json::string(Ref r, char* out, size_t cap) const {
  if (!is(r, Type::String)) return false;
  size_t n = 0;
  const auto put = [&](unsigned c) {
    if (n + 1 >= cap || c == 0) return false;
    out[n++] = static_cast<char>(c);
    return true;
  };
  for (size_t i = nodes_[r].start; i < nodes_[r].end; i++) {
    if (s_[i] != '\\') {
      if (!put(static_cast<unsigned char>(s_[i]))) return false;
      continue;
    }
    const char e = s_[++i];
    if (e != 'u') {
      const char* const from = "\"\\/bfnrt";
      const char* const to = "\"\\/\b\f\n\r\t";
      if (!put(static_cast<unsigned char>(to[strchr(from, e) - from]))) return false;
      continue;
    }
    const auto unit = [&](size_t at) {
      return static_cast<unsigned>(hex(s_[at]) << 12 | hex(s_[at + 1]) << 8 | hex(s_[at + 2]) << 4 | hex(s_[at + 3]));
    };
    unsigned cp = unit(i + 1);
    i += 4;
    if (cp >= 0xDC00 && cp <= 0xDFFF) return false;
    if (cp >= 0xD800 && cp <= 0xDBFF) {
      if (i + 6 >= nodes_[r].end || s_[i + 1] != '\\' || s_[i + 2] != 'u') return false;
      const unsigned low = unit(i + 3);
      if (low < 0xDC00 || low > 0xDFFF) return false;
      cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
      i += 6;
    }
    bool ok;
    if (cp < 0x80) ok = put(cp);
    else if (cp < 0x800) ok = put(0xC0 | cp >> 6) && put(0x80 | (cp & 63));
    else if (cp < 0x10000) ok = put(0xE0 | cp >> 12) && put(0x80 | (cp >> 6 & 63)) && put(0x80 | (cp & 63));
    else
      ok = put(0xF0 | cp >> 18) && put(0x80 | (cp >> 12 & 63)) && put(0x80 | (cp >> 6 & 63)) && put(0x80 | (cp & 63));
    if (!ok) return false;
  }
  out[n] = '\0';
  return true;
}

void Writer::put(char c) {
  if (n_ == kMaxLineOut) over_ = true;
  else buf_[n_++] = c;
}
void Writer::text(const char* s) {
  while (*s) put(*s++);
}
void Writer::value() {
  if (comma_) put(',');
  comma_ = true;
}
Writer& Writer::open(char bracket) {
  value();
  put(bracket);
  comma_ = false;
  return *this;
}
Writer& Writer::close(char bracket) {
  put(bracket);
  comma_ = true;
  return *this;
}
Writer& Writer::key(const char* k) {
  str(k);
  put(':');
  comma_ = false;
  return *this;
}
Writer& Writer::str(const char* s) {
  value();
  put('"');
  for (; *s; s++) {
    const unsigned char c = static_cast<unsigned char>(*s);
    if (c == '"' || c == '\\') put('\\'), put(*s);
    else put(c < 0x20 || c >= 0x7F ? '?' : *s);  // text that came from outside: never a broken UTF-8 sequence
  }
  put('"');
  return *this;
}
Writer& Writer::integer(int64_t v) {
  value();
  char d[21];
  int n = 0;
  uint64_t u = v < 0 ? 0 - static_cast<uint64_t>(v) : static_cast<uint64_t>(v);
  do d[n++] = static_cast<char>('0' + u % 10), u /= 10;
  while (u);
  if (v < 0) put('-');
  while (n) put(d[--n]);
  return *this;
}
Writer& Writer::num(double v) {
  if (!std::isfinite(v) || fabs(v) > 1e15) return null();
  const int64_t hundredths = llround(v * 100);
  const uint64_t u = static_cast<uint64_t>(hundredths < 0 ? -hundredths : hundredths);
  if (hundredths < 0 && u < 100) {
    value();
    put('-'), put('0');
  } else {
    integer(hundredths / 100);
  }
  if (u % 100) {
    put('.');
    put(static_cast<char>('0' + u % 100 / 10));
    if (u % 10) put(static_cast<char>('0' + u % 10));
  }
  return *this;
}
Writer& Writer::boolean(bool v) {
  value();
  text(v ? "true" : "false");
  return *this;
}
Writer& Writer::null() {
  value();
  text("null");
  return *this;
}

}  // namespace sc
