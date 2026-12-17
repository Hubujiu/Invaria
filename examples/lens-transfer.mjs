// 单笔、进程内的教学模型。只演示状态和余额，未连接支付系统。
export class Wallet {
  constructor(balance) {
    this.balance = balance;
  }

  pay(amount) {
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > this.balance) return false;
    this.balance -= amount;
    return true;
  }

  receive(amount) {
    this.balance += amount;
  }
}

export class Transfer {
  state = 'new';

  constructor(payer, payee, amount) {
    this.payer = payer;
    this.payee = payee;
    this.amount = amount;
  }

  debit() {
    if (this.state !== 'new' || !this.payer.pay(this.amount)) return false;
    this.state = 'pending';
    return true;
  }

  // 模拟 B 的应答。没有回执时不能推断到账结果，禁止直接退款。
  credit(reply) {
    if (this.state !== 'pending') return false;
    if (reply === 'accepted') {
      this.payee.receive(this.amount);
      this.state = 'settled';
    } else if (reply === 'declined') {
      this.state = 'refund_pending';
    } else {
      this.state = 'unknown';
    }
    return this.state === 'settled';
  }

  compensate() {
    if (this.state !== 'refund_pending') return false;
    this.payer.receive(this.amount);
    this.state = 'refunded';
    return true;
  }
}
