import test from 'node:test'
import assert from 'node:assert/strict'
import {lend, lendFixed, kiosk} from '../src/desk.mjs'

test('the old desk silently loses a waitlisted badge', () => {
  assert.equal(lend('A-12', 0), undefined)
  assert.equal(lendFixed('A-12', 0), 'queue')
  assert.equal(kiosk('A-12', 0), 'ask staff')
})
