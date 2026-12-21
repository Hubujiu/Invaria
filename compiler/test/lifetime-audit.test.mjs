import {test} from 'node:test'
import assert from 'node:assert/strict'
import {extract} from '../facts.mjs'
import {fixture} from './lifetime-audit-cases.mjs'

test('a header with internal linkage gets a distinct destructor per including unit, even with equal basenames',()=>{
  for(const id of ['contextOff','contextOn']){
    const {input:{sources},client,worker}=fixture(id)
    const other='src/catalog/checkout.cpp'
    sources[other]=sources['src/orders/other.cpp'].replace('guard.hpp','../orders/guard.hpp')
    delete sources['src/orders/other.cpp']
    const g=extract(sources)
    assert.deepEqual(g.problems,[])
    const cleanup=f=>g.calls.find(c=>c.file===f&&c.resolution==='destructor').to
    const calls=g.calls.filter(c=>c.file===worker)
    assert.notEqual(cleanup(client),cleanup(other))
    assert.deepEqual(calls.map(c=>[c.from,c.to]),[[cleanup(id==='contextOn'?client:other),'src/inventory/api.cpp#Reserve']])
  }
})

test('discarded branches and prvalues stay separate from ordinary control flow, VLAs and evaluated typeid',()=>{
  const file='src/use.cpp'
  const g=extract({[file]:`#include <typeinfo>
struct W { int len=1; W(int,int){} virtual ~W(){} };
void check(int i) {
  if constexpr(false) { W ignored(i,i); }
  if constexpr(true) { W active(i,i); } else { W ignored(i,i); }
  if constexpr(true; true) { W active(i,i); }
  (void)sizeof W(i,i); (void)typeid(W(i,i));
  decltype(W(i,i)) value(i,i);
  (void)sizeof(int[W(i,i).len]);
  (void)typeid(*new W(i,i));
  goto commit; if(false) {commit: W active(i,i);}
}`})
  assert.deepEqual(g.problems,[])
  assert.deepEqual(g.calls.filter(c=>c.resolution==='constructor').map(c=>c.line),[5,6,8,9,10,11])
})

test('system ownership checks distinguish a same-named project type, pointers, references and a fake nullopt_t',()=>{
  const file='src/test.cpp'
  const g=extract({[file]:`#include <array>
#include <memory>
#include <optional>
#include <tuple>
#include <vector>
struct nullopt_t {};
struct W { W(){} W(nullopt_t){} ~W(){} };
template<class T> struct vector {vector(int){}};
void check(W& ref){
    std::array<W*,1> raw{&ref};
    std::tuple<W&> borrowed(ref);
    vector<W> unrelated(1);
    std::optional<W> none(std::nullopt);
    std::optional<W> present(nullopt_t{});
    std::unique_ptr<W> p; p.reset(new W);
    std::vector<W> v; v.resize(1);
}`})
  assert.deepEqual(g.problems.map(p=>[p.line,p.message]),[[14,'Unresolved C++ lifetime in std::optional'],
    [15,'Unresolved C++ lifetime in std::unique_ptr'],[16,'Unresolved C++ lifetime in std::vector']])
})

test('member layouts follow nested owned elements through library wrappers without following pointers',()=>{
  const g=extract({'src/a.cpp':`#include <array>
struct W { ~W(){} };
struct Job { std::array<W,1> tasks; };
void checkout(){
  Job job{};
  std::array<std::array<W,1>,1> nested{};
  std::array<std::array<W*,1>,1> pointers{};
}`})
  assert.deepEqual(g.problems.map(p=>[p.line,p.proof.detail]),[[5,'W::~W'],[6,'W::~W']])
})
