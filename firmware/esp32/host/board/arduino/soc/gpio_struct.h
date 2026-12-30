#pragma once
#include <cstdint>
struct SimGpio {
  uint32_t in, out_w1tc;
  struct {
    uint32_t val;
  } in1, out1_w1tc, func_out_sel_cfg[40];
};
inline SimGpio GPIO;
