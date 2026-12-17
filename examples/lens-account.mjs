// 教学接口。调用方只传两个参数，存储由外部适配器负责。
export class Account {
  constructor(save) {
    this.save = save;
  }

  update(name, password) {
    if (typeof name !== 'string' || !name.trim()) return false;
    if (typeof password !== 'string' || !password) return false;
    return this.save(name.trim(), password);
  }
}
