import test from 'node:test';
import assert from 'node:assert/strict';
import { findMatchingMember } from '../src/lib/ministryMemberLinks';
import { chooseMinistryLeaderAccount } from '../src/lib/ministryLeaderLinks';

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

test('legacy ministry leader names link to the single active matching account', () => {
  const accounts = [
    { uid: 'u1', name: 'Emelia Konadu  Mensah ', role: 'MINISTRY_LEADER', status: 'active' },
    { uid: 'u2', name: 'Hannah Larbi', role: 'GROUP_LEADER', status: 'active' },
    { uid: 'u3', name: 'Hannah Larbi', role: 'GROUP_LEADER', status: 'suspended' },
  ];
  assert.equal(chooseMinistryLeaderAccount(accounts, 'Emelia Konadu Mensah')?.uid, 'u1');
  assert.equal(chooseMinistryLeaderAccount(accounts, 'Hannah Larbi ')?.uid, 'u2');
  assert.equal(chooseMinistryLeaderAccount(accounts, ' Nobody Here'), null);
});

test('duplicate leader names prefer the account that has actually been used', () => {
  const accounts = [
    { uid: 'placeholder', name: 'Prince Eghan ', role: 'GROUP_LEADER', status: 'active', username: null, lastLogin: null, memberId: null },
    { uid: 'real', name: 'Prince  Eghan ', role: 'GROUP_LEADER', status: 'active', username: 'prince.eghan', lastLogin: new Date(), memberId: 'm1' },
  ];
  assert.equal(chooseMinistryLeaderAccount(accounts, 'Prince Eghan')?.uid, 'real');
  assert.equal(chooseMinistryLeaderAccount([
    { uid: 'a', name: 'Same Name', role: 'MEMBER', status: 'active' },
    { uid: 'b', name: 'Same  Name ', role: 'MEMBER', status: 'active' },
  ], 'Same Name'), null);
});
