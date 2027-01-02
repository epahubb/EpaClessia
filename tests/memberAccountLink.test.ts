import test from 'node:test';
import assert from 'node:assert/strict';
import { findMemberRecordForAccount } from '../src/lib/memberAccountLink';

const members = [
  { id: 'm1', firstName: 'Hannah ', lastName: 'Larbi ', phone: '0545882733' },
  { id: 'm2', firstName: 'Kojo', lastName: 'Mensah', phone: '0244 000 001' },
  { id: 'm3', firstName: 'Kojo', lastName: 'Mensah', phone: '0244 000 001' },
];

test('unlinked portal accounts match an existing member by phone and full name', () => {
  assert.equal(findMemberRecordForAccount({ name: 'Hannah  Larbi ', phone: '+233 54 588 2733' }, members.slice(0, 1))?.id, 'm1');
  assert.equal(findMemberRecordForAccount({ name: 'Kojo Mensah', phone: '0244000001' }, [members[1]])?.id, 'm2');
});

test('phone-only, name-only and ambiguous matches are not linked by guesswork', () => {
  assert.equal(findMemberRecordForAccount({ name: 'Hannah Larbi', phone: '' }, members), null);
  assert.equal(findMemberRecordForAccount({ name: 'Someone Else', phone: '0545882733' }, members), null);
  assert.equal(findMemberRecordForAccount({ name: 'Kojo Mensah', phone: '0244000001' }, members), null);
});
