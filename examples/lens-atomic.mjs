// 可控调度示例。第一次 next() 读数并暂停，第二次 next() 给出扣减结果。
export class ReservedStock {
  #count = new Int32Array(new SharedArrayBuffer(4));

  constructor(reserved) {
    if (!Number.isInteger(reserved) || reserved < 0 || reserved > 0x7fffffff) {
      throw new RangeError('Invalid reservation');
    }
    Atomics.store(this.#count, 0, reserved);
  }

  get reserved() {
    return Atomics.load(this.#count, 0);
  }

  *split(qty) {
    const seen = this.reserved;
    const allowed = canDebit(qty, seen);
    yield seen;
    if (!allowed) return false;
    // 风险点：先前的检查无法约束另一个请求。
    Atomics.sub(this.#count, 0, qty);
    return true;
  }

  *cas(qty) {
    let seen = this.reserved;
    yield seen;
    while (canDebit(qty, seen)) {
      const actual = Atomics.compareExchange(this.#count, 0, seen, seen - qty);
      if (actual === seen) return true;
      seen = actual;
    }
    return false;
  }
}

function canDebit(qty, remaining) {
  return Number.isSafeInteger(qty) && qty > 0 && qty <= remaining;
}
