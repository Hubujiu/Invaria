#pragma once
#include "data.h"

#define PASTE(A, B) A##B
#define ITEM(K) PASTE(St, ock)[K]
#define DEBIT(K, Q) do { ITEM(K) -= (Q); } while (0)
