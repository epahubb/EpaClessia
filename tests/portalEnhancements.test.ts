import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import knex from 'knex';
import ClientPG from 'knex/lib/dialects/postgres/index.js';
import { PGlite } from '@electric-sql/pglite';
import db from '../src/lib/db';
import churchRouter from '../src/routes/church';
import groupLeaderRouter from '../src/routes/groupLeader';
import superadminExtrasRouter from '../src/routes/superadmin-extras';
import { authenticate, authorizeSuperAdmin } from '../src/middleware/auth';
import { signAccessToken } from '../src/lib/security';

test('group roll call, soft-deleted member recovery, and event editing on real PostgreSQL', async t => {
  const engine = new PGlite(); await engine.waitReady;
  class EmbeddedPostgres extends ClientPG {
    async acquireRawConnection() {
      return { query(config: any, callback: any) {
        engine.query(config.text, config.values).then(result => callback(null, {
          rows: result.rows, fields: result.fields, rowCount: result.affectedRows ?? result.rows.length,
          command: /^\s*(select|with|show)/i.test(config.text) ? 'SELECT' : config.text.trim().split(/\s+/)[0].toUpperCase(),
        }), error => callback(error));
      } };
    }
    async destroyRawConnection() { /* engine belongs to the test, not the pool */ }
  }
  const sql = knex({ client: EmbeddedPostgres as any, connection: {}, pool: { min: 0, max: 1 } });
  const original = db.client; (db as any).client = sql.client;
  let server: any;
  try {
    await sql.schema.createTable('tenants', x => {
      x.string('id').primary(); x.string('name'); x.string('status').defaultTo('active');
      x.string('logo'); x.string('logoMimeType');
    });
    await sql.schema.createTable('users', x => {
      x.string('uid').primary();
      for (const f of ['tenantId', 'name', 'email', 'username', 'role', 'status', 'password', 'memberId']) x.string(f);
      x.timestamp('createdAt');
    });
    await sql.schema.createTable('members', x => {
      x.string('id').primary();
      for (const f of ['tenantId', 'firstName', 'lastName', 'email', 'phone', 'membershipId', 'membershipStatus', 'groupId', 'groupName', 'photoMimeType', 'deletedBy', 'familyId', 'ministryId', 'approvalStatus', 'occupation', 'gender', 'maritalStatus', 'address']) x.string(f);
      x.binary('photo');
      x.timestamp('photoUpdatedAt');
      x.timestamp('deletedAt');
      x.timestamp('createdAt');
      x.timestamp('dateOfBirth');
      x.timestamp('anniversaryDate');
      x.text('education'); x.text('children'); x.text('medical');
    });
    await sql.schema.createTable('church_groups', x => {
      x.string('id').primary();
      for (const f of ['tenantId', 'name', 'description', 'leaderId', 'leaderName', 'meetingDay', 'meetingTime', 'location']) x.string(f);
      x.integer('sortOrder'); x.boolean('active').defaultTo(true); x.timestamp('createdAt');
    });
    await sql.schema.createTable('events', x => {
      x.string('id').primary();
      for (const f of ['tenantId', 'title', 'description', 'location', 'category', 'ministryId', 'createdBy']) x.string(f);
      x.timestamp('startTime'); x.timestamp('endTime'); x.timestamp('createdAt');
    });
    await sql.schema.createTable('event_attendance', x => {
      x.increments('id');
      for (const f of ['tenantId', 'eventId', 'memberId', 'status', 'method', 'checkedInBy']) x.string(f);
      x.boolean('present'); x.timestamp('checkInAt'); x.timestamp('createdAt');
    });
    await sql.schema.createTable('ministry_members', x => {
      x.string('id'); for (const f of ['tenantId', 'memberId', 'ministryId', 'name', 'role', 'status']) x.string(f);
      x.timestamp('joinedAt'); x.timestamp('createdAt');
    });
    await sql.schema.createTable('group_followups', x => {
      x.string('id').primary();
      for (const f of ['tenantId', 'groupId', 'memberId', 'createdBy', 'type', 'note', 'status']) x.string(f);
      x.timestamp('dueAt'); x.timestamp('createdAt'); x.timestamp('updatedAt');
    });
    await sql.schema.createTable('audit_logs', x => {
      x.increments('id'); for (const f of ['adminUid', 'action', 'resource', 'resourceId', 'ipAddress', 'userAgent']) x.string(f);
      x.timestamp('createdAt');
    });
    await sql.schema.createTable('church_activity_log', x => {
      x.increments('id'); for (const f of ['tenantId', 'userId', 'userName', 'action', 'entity', 'entityId', 'details', 'ipAddress']) x.string(f);
      x.timestamp('createdAt');
    });

    await sql('tenants').insert([
      { id: 'a', name: 'Grace Church', status: 'active' },
      { id: 'b', name: 'Other Church', status: 'active' },
    ]);
    const accounts = [
      { uid: 'super', tenantId: 'platform', role: 'SUPER_ADMIN', name: 'Platform Admin', status: 'active' },
      { uid: 'admin', tenantId: 'a', role: 'CHURCH_ADMIN', name: 'Grace Admin', status: 'active' },
      { uid: 'leader', tenantId: 'a', role: 'GROUP_LEADER', name: 'Cell Leader', status: 'active' },
    ];
    await sql('users').insert(accounts);
    await sql('church_groups').insert([
      { id: 'g1', tenantId: 'a', name: 'Grace Cell', leaderId: 'leader', active: true },
      { id: 'g2', tenantId: 'a', name: 'Other Cell', leaderId: 'other-leader', active: true },
    ]);
    const photo = Buffer.from([1, 2, 3, 4]);
    await sql('members').insert([
      { id: 'm1', tenantId: 'a', firstName: 'Ama', lastName: 'Member', membershipId: '000001', membershipStatus: 'active', groupId: 'g1', groupName: 'Grace Cell', photo, photoMimeType: 'image/png', createdAt: new Date('2026-01-01') },
      { id: 'm2', tenantId: 'a', firstName: 'Kojo', lastName: 'Member', membershipId: '000002', membershipStatus: 'active', groupId: 'g1', groupName: 'Grace Cell', createdAt: new Date('2026-01-02') },
      { id: 'm3', tenantId: 'b', firstName: 'Foreign', lastName: 'Member', membershipId: '000003', membershipStatus: 'active', groupId: 'gb', createdAt: new Date('2026-01-03') },
      { id: 'm4', tenantId: 'a', firstName: 'Esi', lastName: 'Other', membershipId: '000004', membershipStatus: 'active', groupId: 'g2', groupName: 'Other Cell', photo, photoMimeType: 'image/png', createdAt: new Date('2026-01-04') },
    ]);
    await sql('events').insert([
      { id: 'ev1', tenantId: 'a', title: 'Sunday Service', startTime: new Date('2030-10-04T09:00:00Z'), endTime: new Date('2030-10-04T11:00:00Z'), category: 'service', location: 'Main Hall', createdAt: new Date('2026-09-01') },
      { id: 'ev2', tenantId: 'b', title: 'Foreign Service', startTime: new Date('2030-10-04T09:00:00Z'), createdAt: new Date('2026-09-01') },
    ]);

    const app = express();
    app.use(express.json());
    app.use('/church', authenticate, churchRouter);
    app.use('/group-leader', authenticate, groupLeaderRouter);
    app.use('/superadmin', authenticate, authorizeSuperAdmin, superadminExtrasRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const tokens = Object.fromEntries(accounts.map(account => [account.uid, signAccessToken({ uid: account.uid, tenantId: account.tenantId, role: account.role }) ]));
    const request = async (path: string, user = 'admin', body?: any, method?: string) => {
      const actualMethod = method || (body === undefined ? 'GET' : 'POST');
      const res = await fetch(base + path, {
        method: actualMethod,
        headers: { Authorization: 'Bearer ' + tokens[user], 'Content-Type': 'application/json' },
        ...(body === undefined || body === null ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() as any };
    };

    await t.test('group leaders list events and mark attendance only for their own group members', async () => {
      const events = await request('/group-leader/groups/g1/events', 'leader');
      assert.equal(events.status, 200, JSON.stringify(events.body));
      assert.deepEqual(events.body.data.map((e: any) => e.id), ['ev1']);

      const sheet = await request('/group-leader/groups/g1/events/ev1/rollcall', 'leader');
      assert.equal(sheet.status, 200, JSON.stringify(sheet.body));
      assert.deepEqual(sheet.body.entries.map((e: any) => e.memberId).sort(), ['m1', 'm2']);
      assert.equal(sheet.body.entries.find((e: any) => e.memberId === 'm1').hasPhoto, true);
      assert.equal(sheet.body.entries.find((e: any) => e.memberId === 'm2').hasPhoto, false);
      assert.equal(sheet.body.entries.every((e: any) => e.present === null), true);

      const saved = await request('/group-leader/groups/g1/events/ev1/rollcall', 'leader', {
        entries: [{ memberId: 'm1', present: true }, { memberId: 'm2', present: false }],
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.saved, 2);
      const stored = await sql('event_attendance').where({ tenantId: 'a', eventId: 'ev1' }).orderBy('memberId');
      assert.equal(stored.length, 2);
      assert.equal(stored.find((r: any) => r.memberId === 'm1').present, true);
      assert.equal(stored.find((r: any) => r.memberId === 'm1').method, 'manual');
      assert.equal(stored.find((r: any) => r.memberId === 'm1').checkedInBy, 'leader');
      assert.equal(stored.find((r: any) => r.memberId === 'm2').present, false);

      const reloaded = await request('/group-leader/groups/g1/events/ev1/rollcall', 'leader');
      assert.equal(reloaded.body.summary.present, 1);
      assert.equal(reloaded.body.summary.absent, 1);

      assert.equal((await request('/group-leader/groups/g1/events/ev1/rollcall', 'leader', {
        entries: [{ memberId: 'm4', present: true }],
      })).status, 404);
      assert.equal((await request('/group-leader/groups/g1/events/ev1/rollcall', 'leader', {
        entries: [{ memberId: 'm3', present: true }],
      })).status, 404);
      assert.equal(Number((await sql('event_attendance').where({ memberId: 'm4' }).count('* as n').first())!.n), 0);
      assert.equal((await request('/group-leader/groups/g2/events/ev1/rollcall', 'leader')).status, 404);
    });

    await t.test('group leaders can load portraits only for their own group; admins can load any church member', async () => {
      const own = await fetch(base + '/group-leader/members/m1/photo', { headers: { Authorization: 'Bearer ' + tokens.leader } });
      assert.equal(own.status, 200);
      assert.deepEqual(Buffer.from(await own.arrayBuffer()), Buffer.from([1, 2, 3, 4]));
      assert.equal(own.headers.get('content-type'), 'image/png');
      const otherGroup = await fetch(base + '/group-leader/members/m4/photo', { headers: { Authorization: 'Bearer ' + tokens.leader } });
      assert.equal(otherGroup.status, 404);
      const foreign = await fetch(base + '/group-leader/members/m3/photo', { headers: { Authorization: 'Bearer ' + tokens.leader } });
      assert.equal(foreign.status, 404);
      const adminAny = await fetch(base + '/group-leader/members/m4/photo', { headers: { Authorization: 'Bearer ' + tokens.admin } });
      assert.equal(adminAny.status, 200);
    });

    await t.test('admin deletion soft deletes, hides the member, and superadmin restores or permanently deletes', async () => {
      const removed = await request('/church/members/m1', 'admin', null, 'DELETE');
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      assert.equal(removed.body.softDeleted, true);
      const row = await sql('members').where({ id: 'm1' }).first();
      assert.ok(row, 'row is retained for recovery');
      assert.ok(row.deletedAt);
      assert.equal(row.deletedBy, 'admin');
      assert.ok(row.photo, 'portrait retained while soft deleted');

      const list = await request('/church/members?limit=50', 'admin');
      assert.equal(list.status, 200, JSON.stringify(list.body));
      assert.deepEqual(list.body.data.map((m: any) => m.id).sort(), ['m2', 'm4']);
      const options = await request('/church/members/options', 'admin');
      assert.equal(options.status, 200);
      assert.equal(options.body.data.some((m: any) => m.id === 'm1'), false);
      assert.equal((await request('/church/members/m1', 'admin')).status, 404);

      const overview = await request('/group-leader/groups/g1/overview?from=2026-10-01&to=2026-10-31', 'leader');
      assert.equal(overview.status, 200, JSON.stringify(overview.body));
      assert.deepEqual(overview.body.members.map((m: any) => m.id), ['m2']);
      const sheet = await request('/group-leader/groups/g1/events/ev1/rollcall', 'leader');
      assert.equal(sheet.body.entries.some((e: any) => e.memberId === 'm1'), false);

      assert.equal((await request('/superadmin/deleted-members', 'admin')).status, 403);
      const deleted = await request('/superadmin/deleted-members', 'super');
      assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
      assert.equal(deleted.body.data.length, 1);
      assert.equal(deleted.body.data[0].id, 'm1');
      assert.equal(deleted.body.data[0].churchName, 'Grace Church');
      assert.equal(deleted.body.data[0].hasPhoto, true);
      assert.equal(deleted.body.data[0].deletedByName, 'Grace Admin');

      const photoRes = await fetch(base + '/superadmin/deleted-members/m1/photo', { headers: { Authorization: 'Bearer ' + tokens.super } });
      assert.equal(photoRes.status, 200);
      assert.deepEqual(Buffer.from(await photoRes.arrayBuffer()), Buffer.from([1, 2, 3, 4]));

      assert.equal((await request('/superadmin/deleted-members/m2', 'super', null, 'DELETE')).status, 404);
      assert.ok(await sql('members').where({ id: 'm2' }).first(), 'active member cannot be permanently deleted');

      const restored = await request('/superadmin/deleted-members/m1/restore', 'super', {});
      assert.equal(restored.status, 200, JSON.stringify(restored.body));
      assert.equal((await sql('members').where({ id: 'm1' }).first()).deletedAt, null);
      const listAgain = await request('/church/members?limit=50', 'admin');
      assert.ok(listAgain.body.data.some((m: any) => m.id === 'm1'));

      await request('/church/members/m1', 'admin', null, 'DELETE');
      const purged = await request('/superadmin/deleted-members/m1', 'super', null, 'DELETE');
      assert.equal(purged.status, 200, JSON.stringify(purged.body));
      assert.equal(await sql('members').where({ id: 'm1' }).first(), undefined);
      const afterPurge = await request('/superadmin/deleted-members', 'super');
      assert.equal(afterPurge.body.data.length, 0);
    });

    await t.test('church admins can edit events with validation and tenant isolation', async () => {
      const updated = await request('/church/events/ev1', 'admin', {
        title: 'Sunday Celebration',
        description: 'Updated gathering',
        location: 'Main Hall',
        category: 'programme',
        startTime: '2030-10-04T10:00:00.000Z',
        endTime: '2030-10-04T12:30:00.000Z',
        ministryId: null,
      }, 'PUT');
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      const stored = await sql('events').where({ id: 'ev1' }).first();
      assert.equal(stored.title, 'Sunday Celebration');
      assert.equal(stored.location, 'Main Hall');
      assert.equal(stored.category, 'programme');
      assert.equal(new Date(stored.startTime).toISOString(), '2030-10-04T10:00:00.000Z');
      assert.equal(new Date(stored.endTime).toISOString(), '2030-10-04T12:30:00.000Z');
      assert.equal(stored.ministryId, null);

      const cleared = await request('/church/events/ev1', 'admin', { location: '', description: '', endTime: null }, 'PUT');
      assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
      const storedCleared = await sql('events').where({ id: 'ev1' }).first();
      assert.equal(storedCleared.location, null);
      assert.equal(storedCleared.description, null);
      assert.equal(storedCleared.endTime, null);

      assert.equal((await request('/church/events/ev1', 'admin', { title: '   ' }, 'PUT')).status, 400);
      assert.equal((await request('/church/events/ev1', 'admin', { startTime: '2030-10-04T12:00:00.000Z', endTime: '2030-10-04T11:00:00.000Z' }, 'PUT')).status, 400);
      assert.equal((await request('/church/events/ev1', 'admin', { startTime: 'not-a-date' }, 'PUT')).status, 400);
      assert.equal((await request('/church/events/ev1', 'admin', {}, 'PUT')).status, 400);
      assert.equal((await request('/church/events/ev2', 'admin', { title: 'Foreign edit' }, 'PUT')).status, 404);
      assert.equal((await sql('events').where({ id: 'ev2' }).first()).title, 'Foreign Service');
      assert.equal((await request('/church/events/ev1', 'leader', { title: 'Leader edit' }, 'PUT')).status, 403);
    });
  } finally {
    if (server) { server.closeAllConnections(); await new Promise<void>(r => server.close(r)); }
    (db as any).client = original;
    await sql.destroy();
    await engine.close();
  }
});
