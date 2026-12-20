import test from 'node:test';
import assert from 'node:assert/strict';
import { findMatchingMember } from '../src/lib/ministryMemberLinks';

const members = [
  { id: 'm1', firstName: 'Desmond ', lastName: 'Roland ', email: 'Ghdeskay1@gmail.com', phone: '+233547680196' },
  { id: 'm2', firstName: 'Prince ', lastName: 'Eghan ', email: 'eghanprince7@gmail.com', phone: '0555755227 ' },
  { id: 'm3', firstName: 'John', lastName: 'Mensah', email: 'john1@example.test', phone: '0244000001' },
  { id: 'm4', firstName: 'John', lastName: 'Mensah', email: 'john2@example.test', phone: '0244000002' },
];

test('manual ministry roster entries match registered members by unique contact or name', () => {
  assert.equal(findMatchingMember(members, { name: 'Someone Else', email: ' eghanprince7@gmail.com ' })?.id, 'm2');
  assert.equal(findMatchingMember(members, { name: 'Someone Else', phone: '0244 000 002' })?.id, 'm4');
  assert.equal(findMatchingMember(members, { name: '  Desmond   Roland ' })?.id, 'm1');
});

test('ambiguous or contradictory manual entries are not linked by guesswork', () => {
  assert.equal(findMatchingMember(members, { name: 'John Mensah' }), null);
  assert.equal(findMatchingMember(members, { name: 'Prince Eghan', email: 'not-his@example.test' }), null);
  assert.equal(findMatchingMember(members, { name: 'Unknown Person' }), null);
});
