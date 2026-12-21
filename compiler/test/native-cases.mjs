// Tiny trusted programs. The same bytes go both to the static front end and
// (only in test:runtime) to an independent native compiler.
export const cases = {
  c: {
    build: ['cc', '-std=c17', '-Wall', '-Werror'],
    body: `int Stock[2]={12, 7}, Other[2]={3, 5};
void update(int choose) {
    int *p = choose ? Stock : Other;
    p[0] -= 2;
    int *head = Stock, *view = head;
    view[0] -= 1;
    1[Stock] = 4;
    Other[Stock[1]-4] += 1;
}
int main(void) {
    update(1);
    return !(Stock[0] == 9 && Stock[1] == 4 && Other[0] == 4);
}
`,
    accesses: [
      [3,'Stock','unknown'], [3,'Other','unknown'], [6,'Stock','write'], [7,'Stock','write'],
      [8,'Other','write'], [8,'Stock','read']
    ]
  },
  cpp: {
    build: ['c++', '-std=c++17', '-Wall', '-Werror'],
    body: `#include <vector>
std::vector<int> Stock{12,7};
int Other[2]={0,0};
void update(bool choose) {
    auto *p = Stock.data();
    p[0] -= 1;
    auto &r = Stock.front();
    --r;
    int &s = choose ? Stock.at(0) : Other[0];
    --s;
}
int main() {
    update(true);
    return !(Stock[0] == 9 && Other[0] == 0);
}
`,
    accesses: [[6,'Stock','write'],[8,'Stock','write'],[9,'Stock','unknown'],[9,'Other','unknown']]
  },
  rs: {
    build: ['rustc','--edition=2021','-A','non_upper_case_globals'],
    body: `use std::sync::{Mutex,atomic::{AtomicI32,Ordering}};
pub static Stock: [AtomicI32; 2] = [AtomicI32::new(12),AtomicI32::new(0)];
pub static Held: Mutex<[i32;2]> = Mutex::new([0;2]);
fn update(i:usize) {
    Stock.get(i).unwrap().fetch_sub(1,Ordering::SeqCst);
    let x = Stock.get(i).expect("SKU");
    x.store(10,Ordering::SeqCst);
    let other = AtomicI32::new(0);
    for x in [&other] { x.store(2,Ordering::SeqCst); }
    if let Some(v) = Stock.get(i) { v.fetch_sub(1,Ordering::SeqCst); }
    let mut locked = Held.lock().unwrap();
    locked[i] += 1;
    let _left = Stock.first().unwrap().load(Ordering::SeqCst);
    Stock.get(i).map(|entry|entry.load(Ordering::SeqCst));
}
fn main() {
    update(0);
    assert_eq!(Stock[0].load(Ordering::SeqCst),9);
    assert_eq!(Held.lock().unwrap()[0],1);
}
`,
    accesses: [[5,'Stock','write'],[7,'Stock','write'],[10,'Stock','write'],
      [12,'Held','write'],[13,'Stock','read'],[14,'Stock','read']]
  }
}
// The base class intentionally bypasses the guard. Conversion by value
// slices off the override, while a base reference preserves dispatch.
export const virtualKinds=['shared','references','split','pointers','sliced']
export function cppVirtual(kind){
  const split=kind==='split'||kind==='pointers'||kind==='configured'
  const base=`#pragma once
#include "api.hpp"
struct Port {
    virtual bool debit(int sku,int qty) {return inventory::Hold(sku,qty);}
};`
  const arg={
    shared:'Port& x=a; Port& y=b; Port& p=qty>0 ? x : y;',
    references:'Port& p=qty>0 ? static_cast<Port&>(a) : static_cast<Port&>(b);',
    split:'Port& x=a; Port& y=b; Port& p=qty>0 ? x : y;',
    configured:'Port& x=a; Port& y=b; Port& p=(GUARD & 1) != 0 ? x : y;',
    pointers:'Port* const q=qty>0 ? static_cast<Port*>(&a) : static_cast<Port*>(&b); Port& p=*q;',
    sliced:'Port&& p=qty>0 ? static_cast<Port>(a) : static_cast<Port>(b);'
  }[kind]
  if(!arg)throw Error('unknown C++ dispatch example '+kind)
  return {
    'src/inventory/port.hpp':base+'\n',
    'src/orders/checkout.cpp':`#include "../inventory/port.hpp"
struct Guard:Port {
    bool debit(int sku,int qty) override {return inventory::Reserve(sku,qty);}
};
struct Mirror:${split?'Port':'Guard'} {};
#define SELECTED(P,X,Y,...) ((P).X##Y(__VA_ARGS__))
#define CHECK(P,...) SELECTED(P,de,bit,__VA_ARGS__)
bool Checkout(int sku,int qty) {
    Guard a;
    Mirror b;
    ${arg}
    return CHECK(p,sku,qty);
}
`
  }
}
