#pragma once
#include <cstddef>
#include <cstdint>

namespace sc {
/** HMAC-SHA256 (RFC 2104, FIPS 180-4) as 64 lower-case hex digits and a NUL. */
void hmacSha256Hex(const char* key, size_t keyLen, const char* message, size_t messageLen, char out[65]);
/** Compares n bytes in a time that does not depend on where they differ. */
bool sameBytes(const char* a, const char* b, size_t n);
}  // namespace sc
