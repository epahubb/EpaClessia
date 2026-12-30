import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import knex from 'knex';
import ClientPG from 'knex/lib/dialects/postgres/index.js';
import { PGlite } from '@electric-sql/pglite';
import db from '../src/lib/db';

import platformRouter from '../src/routes/platformWorkspace';
import { invoiceStatusQuery, ticketStatusQuery } from '../src/lib/platformWorkspace';
import workspaceRouter from '../src/routes/workspace';
import ministryRouter from '../src/routes/ministryLeader';
import memberRouter from '../src/routes/member';
import groupRouter from '../src/routes/groupLeader';
import { PAYMENT_DETAIL_FIELDS } from '../src/lib/paymentDetails';
import financeRouter from '../src/routes/financeReports';
import churchRouter from '../src/routes/church';
import { authenticate } from '../src/middleware/auth';
import { signAccessToken } from '../src/lib/security';
import { ministryCounts } from '../src/lib/ministryRoster';

test('portal integration: ministries, member features, and assigned group tools on real PostgreSQL', async t => {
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
    await sql.schema.createTable('tenants', x => { x.string('id').primary(); x.string('name'); x.string('status'); x.integer('smsCredits').defaultTo(0);for(const f of ['planId','city','country'])x.string(f);for(const f of ['subscriptionEndDate','trialEndDate','createdAt'])x.timestamp(f); });
    await sql.schema.createTable('visitors',x=>{x.string('id');x.string('tenantId');});
    await sql.schema.createTable('invoices',x=>{x.string('id');for(const f of ['tenantName','currency','status'])x.string(f);x.decimal('amount',15,2);for(const f of ['dueDate','paidAt','issueDate','createdAt'])x.timestamp(f);});
    await sql.schema.createTable('support_tickets',x=>{x.increments('id');for(const f of ['ticketNumber','subject','priority','status','tenantName'])x.string(f);x.timestamp('createdAt');});
    await sql.schema.createTable('users', x => { x.string('uid').primary(); for(const f of ['tenantId','name','email','username','role','status','password','phone','memberId','verifiedBy','verificationToken'])x.string(f); x.boolean('mustChangePassword'); for(const f of ['createdAt','verifiedAt','verificationExpiresAt']) x.timestamp(f); });
    await sql.schema.createTable('user_tenant_roles', x => { x.string('userId'); x.string('tenantId'); x.string('role'); });
    await sql.schema.createTable('members', x => { x.string('id').primary(); for(const f of ['tenantId','firstName','lastName','ministryId','groupId','groupName','portalUserUid','portalUsername','portalStatus','membershipId','membershipStatus','email','phone','occupation','address','familyId','gender','maritalStatus','branchId','photoUrl','approvalStatus','notes','parentMemberId','spouseMemberId','spouseName'])x.string(f); x.text('commPreferences'); for(const f of ['createdAt','dateOfBirth','anniversaryDate','joinDate','portalInvitedAt','portalPasswordSetAt'])x.timestamp(f); for(const f of ['directoryOptIn','directoryShowPhone','directoryShowEmail'])x.boolean(f).defaultTo(false); });
    await sql.schema.createTable('member_id_sequences', x=>{x.string('tenantId').primary();x.integer('nextValue');});
    await sql.schema.createTable('ministries', x=>{x.string('id').primary();for(const f of ['tenantId','type','name','status','description','leaderName','leaderId','meetingDay','meetingTime','location'])x.string(f);x.integer('memberCount');x.timestamp('createdAt');});
    await sql.schema.createTable('ministry_members', x=>{for(const f of ['id','tenantId','memberId','ministryId','name','role','status','phone','email','createdBy'])x.string(f);x.timestamp('createdAt');x.timestamp('joinedAt');});
    await sql.schema.createTable('ministry_join_requests', x=>{for(const f of ['id','tenantId','memberId','ministryId','status','decidedBy'])x.string(f);for(const f of ['requestedAt','decidedAt','createdAt','updatedAt'])x.timestamp(f);});
    await sql.schema.createTable('ministry_attendance', x=>{for(const f of ['id','tenantId','ministryId','title','notes','recordedBy','unitType'])x.string(f);x.integer('presentCount').defaultTo(0);x.integer('totalCount').defaultTo(0);for(const f of ['sessionDate','createdAt','updatedAt'])x.timestamp(f);});
    await sql.schema.createTable('member_dues', x => { x.string('id').primary(); for (const f of ['tenantId','name','description','currency','frequency']) x.string(f); x.decimal('amount',15,2); x.boolean('active'); x.boolean('recurring'); x.timestamp('startDate'); x.timestamp('endDate'); x.integer('collectionDay'); x.timestamp('createdAt'); });
    await sql.schema.createTable('member_dues_payments', x => { x.string('id').primary(); for (const f of ['tenantId','duesId','memberId','currency','chargeBearer','serviceChargeStatus','serviceChargeSettlementId','status','paymentMethod','reference','externalReference','collectionPeriod','recordedBy']) x.string(f); x.text('notes'); for(const f of ['amount','chargeAmount','netAmount','totalAmount']) x.decimal(f,15,2); x.timestamp('paidAt'); x.timestamp('createdAt'); });
    await sql.schema.createTable('church_groups', x=>{x.string('id').primary();for(const f of ['tenantId','name','leaderId','leaderName','description','meetingDay','meetingTime','location'])x.string(f);x.integer('sortOrder');x.boolean('active');x.timestamp('createdAt');});
    await sql.schema.createTable('sermons', x=>{x.string('id').primary();for(const f of ['tenantId','title','speaker','seriesName','description','scripture','videoUrl','audioUrl','notesUrl','thumbnailUrl','tags'])x.string(f);x.timestamp('date');x.timestamp('createdAt');x.integer('durationMinutes');x.boolean('published').defaultTo(true);});
    await sql.schema.createTable('prayer_requests', x=>{x.string('id').primary();for(const f of ['tenantId','requesterName','requesterMemberId','request','category','status','createdBy'])x.string(f);x.boolean('isPrivate');x.timestamp('createdAt');x.timestamp('updatedAt');});
    await sql.schema.createTable('events', x=>{x.string('id').primary();for(const f of ['tenantId','ministryId','title','location'])x.string(f);x.timestamp('startTime');x.timestamp('endTime');});
    await sql.schema.createTable('event_attendance', x=>{x.increments('id');for(const f of ['tenantId','memberId','eventId','status','method'])x.string(f);x.boolean('present');x.timestamp('checkInAt');});
    await sql.schema.createTable('donations', x=>{x.increments('id');for(const f of ['tenantId','ministryId','currency','purpose','status','donorName','memberId','email','paymentMethod','reference'])x.string(f);x.decimal('amount');for(const f of ['createdAt','receivedAt'])x.timestamp(f);for(const field of PAYMENT_DETAIL_FIELDS) { if(field==='paymentDate')x.timestamp(field);else x.string(field); }});
    await sql.schema.createTable('expenses', x=>{x.string('id');for(const f of ['tenantId','ministryId','currency','description','status','vendor','category','recordedBy','paymentMethod'])x.string(f);x.decimal('amount');x.timestamp('date');x.timestamp('createdAt');for(const field of PAYMENT_DETAIL_FIELDS) { if(field==='paymentDate')x.timestamp(field);else x.string(field); }});
    await sql.schema.createTable('system_settings', x=>{x.string('key');x.text('value');});
    await sql.schema.createTable('church_settings', x=>{x.string('tenantId');x.string('key');x.text('value');});
    await sql.schema.createTable('communications_log', x=>{x.increments('id');for(const f of ['tenantId','channel','recipient','subject','message','status','sentBy'])x.string(f);x.timestamp('createdAt');});
    await sql.schema.createTable('church_finance_invoices', x => { for(const f of ['id','tenantId','recipient','description','currency','status']) x.string(f); x.decimal('amount',15,2); x.timestamp('issueAt'); x.timestamp('dueAt'); });
    await sql.schema.createTable('budgets', x => { x.string('id'); x.string('tenantId'); x.string('fiscalYear'); x.string('category'); x.decimal('allocated'); x.decimal('spent'); });
    await sql.schema.createTable('pledges', x => { x.string('id'); x.string('tenantId'); x.timestamp('createdAt'); });
    await sql.schema.createTable('audit_logs',x=>{x.increments('id');for(const f of ['adminUid','action','resource','resourceId','ipAddress','userAgent'])x.string(f);x.timestamp('createdAt');});
    await sql.schema.createTable('church_activity_log',x=>{x.increments('id');for(const f of ['tenantId','userId','userName','action','entity','entityId','details','ipAddress'])x.string(f);x.timestamp('createdAt');});
    await sql('tenants').insert([{id:'a',name:'Grace Church',status:'active'},{id:'b',name:'Other Church',status:'active'}]);
    const accounts=[{uid:'super',tenantId:'platform',role:'SUPER_ADMIN',name:'Platform Admin'},{uid:'secretary',tenantId:'a',role:'SECRETARY',name:'Secretary'},{uid:'minleader',tenantId:'a',role:'MINISTRY_LEADER',name:'Ministry Leader'},{uid:'finance',tenantId:'a',role:'FINANCE',name:'Accountant'},{uid:'admin',tenantId:'a',role:'CHURCH_ADMIN',name:'Admin'},{uid:'member',tenantId:'a',role:'MEMBER',name:'Ama',memberId:'m1'},{uid:'candidate',tenantId:'a',role:'MEMBER',name:'Ministry Candidate'},{uid:'leader',tenantId:'a',role:'GROUP_LEADER',name:'Leader',memberId:'m2'}].map(x=>({...x,status:'active'}));await sql('users').insert(accounts);
    await sql('members').insert([{id:'m1',tenantId:'a',firstName:'Ama',lastName:'Member',membershipId:'000001',ministryId:'min1',groupId:'g1',email:'ama@example.test',phone:'000',membershipStatus:'active',directoryOptIn:true,directoryShowPhone:false,directoryShowEmail:true},{id:'m2',tenantId:'a',firstName:'Kojo',lastName:'Member',membershipId:'000002',groupId:'g1',membershipStatus:'active'},{id:'m3',tenantId:'b',firstName:'Foreign',lastName:'Member',groupId:'g2',directoryOptIn:true,membershipStatus:'active'}]);
    await sql('ministries').insert([{id:'min1',tenantId:'a',name:'Youth',leaderId:'minleader',type:'ministry',status:'active',memberCount:99},{id:'min2',tenantId:'a',name:'Choir',type:'ministry',status:'active'},{id:'foreign',tenantId:'b',name:'Other Youth',status:'active'}]);
    await sql('ministry_members').insert([{id:'link1',tenantId:'a',memberId:'m1',ministryId:'min1'},{id:'stale',tenantId:'a',memberId:'deleted',ministryId:'min1'}]);
    await sql('church_groups').insert([{id:'g1',tenantId:'a',name:'Grace Cell',leaderId:'leader',active:true},{id:'g2',tenantId:'b',name:'Foreign Cell',active:true}]);
    await sql('events').insert([{id:'ev1',tenantId:'a',ministryId:'min1',title:'Youth meeting',startTime:new Date('2026-10-01T10:00:00Z')},{id:'ev2',tenantId:'a',title:'Church meeting',startTime:new Date('2026-10-01T11:00:00Z')}]);
    await sql('event_attendance').insert([{tenantId:'a',eventId:'ev1',memberId:'m1',present:true,status:'checked_in'},{tenantId:'a',eventId:'ev2',memberId:'m1',present:false,status:'absent'}]);
    await sql('donations').insert([{tenantId:'a',ministryId:'min1',amount:100.11,currency:'GHS',status:'completed',createdAt:new Date('2026-10-01')},{tenantId:'a',amount:999,currency:'GHS',status:'completed',createdAt:new Date('2026-10-01')},{tenantId:'b',ministryId:'min1',amount:999,currency:'GHS',status:'completed',createdAt:new Date('2026-10-01')}]);
    await sql('expenses').insert({id:'exp1',tenantId:'a',ministryId:'min1',amount:30,currency:'GHS',status:'paid',date:new Date('2026-10-01')});
    const app=express();app.use(express.json());app.use('/platform',authenticate,platformRouter);app.use('/workspace',authenticate,workspaceRouter);app.use('/ministry',authenticate,ministryRouter);app.use('/finance',authenticate,financeRouter);app.use('/church',authenticate,churchRouter);app.use('/member',authenticate,memberRouter);app.use('/group',authenticate,groupRouter);
    server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));const base='http://127.0.0.1:'+server.address().port;
    const tokens=Object.fromEntries(accounts.map(x=>[x.uid,signAccessToken({uid:x.uid,tenantId:x.tenantId,role:x.role})]));
    const request=async(path:string,user='member',body?:any,method='POST')=>{const r=await fetch(base+path,{method:body===undefined?'GET':method,headers:{Authorization:'Bearer '+tokens[user],'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,body:await r.json() as any};};
    await t.test('platform command center is superadmin-only and records currencies and real queues',async()=>{assert.equal((await request('/platform/workspace-overview','member')).status,403);assert.equal((await request('/platform/workspace-overview','admin')).status,403);await sql('tenants').where({id:'a'}).update({planId:'basic',createdAt:new Date(),trialEndDate:new Date(Date.now()+10*86400000)});await sql('tenants').insert({id:'deleted',name:'Deleted Church',status:'deleted',createdAt:new Date()});await sql('members').insert({id:'deleted-member',tenantId:'deleted',firstName:'Archived'});await sql('support_tickets').insert([{subject:'Urgent open',priority:'urgent',status:'open',createdAt:new Date()},{subject:'Normal progress',priority:'normal',status:'in_progress',createdAt:new Date()},{subject:'Resolved urgent',priority:'urgent',status:'resolved',createdAt:new Date()}]);await sql('invoices').insert([{id:'paid-ghs',amount:30.23,currency:'GHS',status:'paid',paidAt:new Date()},{id:'paid-usd',amount:5,currency:'USD',status:'paid',paidAt:new Date()},{id:'late',amount:25,currency:'GHS',status:'pending',dueDate:new Date(Date.now()-86400000)},{id:'future',amount:999,currency:'GHS',status:'pending',dueDate:new Date(Date.now()+86400000)}]);const r=await request('/platform/workspace-overview?tenantId=b','super');assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.counts.churches,2);assert.equal(r.body.counts.memberRecords,3);assert.equal(r.body.counts.openTickets,2);assert.equal(r.body.counts.urgentTickets,1);assert.equal(r.body.counts.overdueInvoices,1);assert.equal(r.body.counts.expiringChurches,1);assert.equal(r.body.billing.currencies.find((c:any)=>c.currency==='GHS').monthPaid,30.23);assert.equal(r.body.billing.currencies.find((c:any)=>c.currency==='USD').monthPaid,5);assert.equal(r.body.recentChurches.some((c:any)=>c.id==='deleted'),false);assert.equal(r.body.support.some((c:any)=>c.subject==='Resolved urgent'),false);assert.equal(r.body.health.database,'responding');assert.equal((await invoiceStatusQuery(sql('invoices'),'overdue')).length,1);assert.equal((await ticketStatusQuery(sql('support_tickets'),'unresolved')).length,2);await sql('members').where({id:'deleted-member'}).del();await sql('tenants').where({id:'deleted'}).del();});
    await t.test('workspace identity ignores requested church and uses persisted account',async()=>{for(const user of ['member','finance','secretary','minleader','admin','leader']){const r=await request('/workspace/identity?tenantId=b',user);assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.name,'Grace Church');assert.equal(r.body.role,accounts.find(a=>a.uid===user)!.role);}});
    await t.test('secretary summary is role protected and tenant isolated',async()=>{await sql('visitors').insert([{id:'v1',tenantId:'a'},{id:'v2',tenantId:'b'}]);await sql('members').where({id:'m1'}).update({approvalStatus:'pending'});await sql('events').insert([{id:'future-a',tenantId:'a',title:'Our future event',startTime:new Date('2099-01-01')},{id:'future-b',tenantId:'b',title:'Foreign future event',startTime:new Date('2099-01-01')}]);const r=await request('/workspace/secretary-summary?tenantId=b','secretary');assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.members,2);assert.equal(r.body.visitors,1);assert.equal(r.body.pendingApprovals,1);assert.deepEqual(r.body.events.map((e:any)=>e.id),['future-a']);assert.equal((await request('/workspace/secretary-summary','member')).status,403);assert.equal((await request('/workspace/secretary-summary','finance')).status,403);});
    await t.test('ministry leader cannot access unassigned or foreign ministry by direct URL',async()=>{const list=await request('/ministry/ministries','minleader');assert.equal(list.status,200,JSON.stringify(list.body));assert.deepEqual(list.body.map((m:any)=>m.id),['min1']);assert.equal((await request('/ministry/ministries/min2/members','minleader')).status,403);assert.equal((await request('/ministry/ministries/foreign/members','minleader')).status,404);assert.equal((await request('/ministry/ministries/min1/members','member')).status,403);});
    await t.test('derived counts deduplicate links and exclude deleted profiles',async()=>{assert.equal((await ministryCounts(sql,'a')).min1,1);const r=await request('/church/ministries','admin');assert.equal(r.status,200);assert.equal(r.body.data.find((m:any)=>m.id==='min1').memberCount,1);});
    await t.test('ministry side panel scopes roster, attendance, finances and currencies',async()=>{const r=await request('/church/ministries/min1/overview?from=2026-10-01&to=2026-10-02','admin');assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.members.length,1);assert.equal(r.body.members[0].attendance.present,1);assert.equal(r.body.members[0].attendance.absent,0);assert.equal(r.body.totals[0].net,70.11);assert.equal(r.body.events.length,1);assert.equal((await request('/church/ministries/foreign/overview','admin')).status,404);assert.equal((await request('/church/ministries/min1/overview','leader')).status,403);});
    await t.test('member groups load both units without exposing another church',async()=>{const r=await request('/member/groups');assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.length,3);assert.equal(r.body.find((g:any)=>g.id==='g1').joined,true);assert.equal(r.body.some((g:any)=>g.id==='g2'),false);});
    await t.test('members request ministry membership and leaders or admins approve',async()=>{
      const requested=await request('/member/groups/min2/join','member',{});
      assert.equal(requested.status,201,JSON.stringify(requested.body));
      assert.equal(requested.body.status,'pending');
      const repeat=await request('/member/groups/min2/join','member',{});
      assert.equal(repeat.status,200);
      assert.equal(repeat.body.status,'pending');
      const pendingView=await request('/member/groups');
      const pendingMin2=pendingView.body.find((unit:any)=>unit.id==='min2');
      assert.equal(pendingMin2.requestPending,true);
      assert.equal(pendingMin2.joined,false);
      assert.equal(pendingMin2.canRequest,false);
      assert.equal(pendingMin2.canJoin,false);
      assert.equal((await ministryCounts(sql,'a')).min2,undefined);

      const cancelled=await request('/member/groups/min2/leave','member',{});
      assert.equal(cancelled.status,200,JSON.stringify(cancelled.body));
      assert.equal(cancelled.body.status,'cancelled');
      assert.equal((await request('/member/groups/min2/join','member',{})).status,201);

      assert.equal((await request('/church/ministries/min2/join-requests','member')).status,403);
      assert.equal((await request('/church/ministries/min2/join-requests','minleader')).status,403);
      const list=await request('/church/ministries/min2/join-requests','admin');
      assert.equal(list.status,200,JSON.stringify(list.body));
      assert.equal(list.body.data.length,1);
      const requestId=list.body.data[0].id;
      assert.equal((await request(`/church/ministries/min2/join-requests/${requestId}/approve`,'minleader',{})).status,403);

      const approved=await request(`/church/ministries/min2/join-requests/${requestId}/approve`,'admin',{});
      assert.equal(approved.status,200,JSON.stringify(approved.body));
      assert.equal(approved.body.status,'approved');
      assert.equal((await ministryCounts(sql,'a')).min2,1);
      const joinedView=await request('/member/groups');
      assert.equal(joinedView.body.find((unit:any)=>unit.id==='min2').joined,true);
      assert.equal((await request('/member/groups/min2/leave','member',{})).status,403);

      const rejectedRequest=await request('/member/groups/min2/join','leader',{});
      assert.equal(rejectedRequest.status,201,JSON.stringify(rejectedRequest.body));
      const pendingAgain=(await request('/church/ministries/min2/join-requests','admin')).body.data.find((r:any)=>r.memberId==='m2');
      assert.ok(pendingAgain);
      const rejected=await request(`/church/ministries/min2/join-requests/${pendingAgain.id}/reject`,'admin',{});
      assert.equal(rejected.status,200,JSON.stringify(rejected.body));
      assert.equal(rejected.body.status,'rejected');
      const afterReject=await request('/member/groups','leader');
      assert.equal(afterReject.body.find((unit:any)=>unit.id==='min2').requestPending,false);

      const restored=await request('/church/members/m1','admin',{ministryIds:['min1']},'PUT');
      assert.equal(restored.status,200,JSON.stringify(restored.body));
      assert.equal((await ministryCounts(sql,'a')).min2,undefined);
      assert.equal((await ministryCounts(sql,'a')).min1,1);
    });
    await t.test('ministry leaders can edit and delete recorded attendance',async()=>{
      assert.equal((await request('/ministry/ministries/min1/attendance','member',{title:'Nope'})).status,403);
      const created=await request('/ministry/ministries/min1/attendance','minleader',{title:'Thursday Meeting',sessionDate:'2026-10-01',presentCount:1});
      assert.equal(created.status,201,JSON.stringify(created.body));
      const attendanceId=created.body.id;
      assert.equal((await request(`/ministry/ministries/min1/attendance/${attendanceId}`,'minleader',{title:'',presentCount:1},'PUT')).status,400);
      assert.equal((await request(`/ministry/ministries/min1/attendance/${attendanceId}`,'minleader',{presentCount:-1},'PUT')).status,400);
      const updated=await request(`/ministry/ministries/min1/attendance/${attendanceId}`,'minleader',{title:'Friday Meeting',presentCount:2,totalCount:5,notes:'Updated'},'PUT');
      assert.equal(updated.status,200,JSON.stringify(updated.body));
      assert.equal(updated.body.data.title,'Friday Meeting');
      assert.equal(updated.body.data.presentCount,2);
      assert.equal(updated.body.data.totalCount,5);
      assert.equal(updated.body.data.notes,'Updated');
      assert.equal((await request(`/ministry/ministries/min1/attendance/${attendanceId}`,'minleader',{},'DELETE')).status,200);
      const remaining=await request('/ministry/ministries/min1/attendance','minleader');
      assert.equal(remaining.status,200);
      assert.equal(remaining.body.length,0);
      assert.equal((await request(`/ministry/ministries/min1/attendance/${attendanceId}`,'minleader',{},'DELETE')).status,404);
    });
    await t.test('published admin sermon appears in member library, draft stays private',async()=>{const r=await request('/church/sermons','admin',{title:'Hope',videoUrl:'https://example.test/sermon',published:true});assert.equal(r.status,201);await request('/church/sermons','admin',{title:'Draft',published:false});await sql('sermons').insert({id:'foreign-sermon',tenantId:'b',title:'Foreign',published:true});const list=await request('/member/sermons');assert.deepEqual(list.body.data.map((s:any)=>s.title),['Hope']);assert.equal((await request('/church/sermons','admin',{title:'Unsafe',videoUrl:'javascript:alert(1)'})).status,400);});
    await t.test('prayer privacy and directory consent are enforced',async()=>{await request('/member/prayers','member',{request:'Private prayer',isPrivate:true});await request('/member/prayers','leader',{request:'Public prayer',anonymous:true});const r=await request('/member/prayers');assert.equal(r.body.mine.length,1);assert.equal(r.body.wall.length,1);assert.equal(r.body.wall[0].requesterName,'Anonymous');const other=await request('/member/prayers','leader');assert.equal(JSON.stringify(other.body).includes('Private prayer'),false);const directory=await request('/member/directory');assert.equal(directory.body.data.length,1);assert.equal(directory.body.data[0].phone,null);assert.equal(directory.body.data[0].email,'ama@example.test');await request('/member/directory/preferences','member',{directoryOptIn:false},'PUT');assert.equal((await request('/member/directory')).body.data.length,0);const cleanup=await request('/member/prayers','member',{request:'Admin cleanup test'});assert.equal(cleanup.status,201);assert.equal((await request('/member/prayers/'+cleanup.body.id,'leader',{},'DELETE')).status,403);assert.equal((await request('/member/prayers/'+cleanup.body.id,'admin',{},'DELETE')).status,200);assert.equal((await sql('prayer_requests').where({id:cleanup.body.id}).first()),undefined);});
    await t.test('church branding and attendance history load without ambiguous joins',async()=>{assert.equal((await request('/member/branding')).body.name,'Grace Church');const r=await request('/member/attendance/history');assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.data.length,2);});
    await t.test('leader registration cannot forge group, tenant, medical or ministry assignment',async()=>{const r=await request('/group/groups/g1/members','leader',{firstName:'New',lastName:'Member',username:'new.group.member',password:'SyntheticTest!2026',groupId:'g2',tenantId:'b',ministryIds:['foreign'],medical:{notes:'not allowed'}});assert.equal(r.status,201,JSON.stringify(r.body));const saved=await sql('members').where({id:r.body.id}).first();assert.equal(saved.tenantId,'a');assert.equal(saved.groupId,'g1');assert.equal(saved.ministryId,null);assert.equal((await request('/group/groups/g2/members','leader',{firstName:'No',lastName:'Access'})).status,404);});
    await t.test('group messages cannot target foreign recipients; missing providers report failures',async()=>{assert.equal((await request('/group/groups/g1/communications','leader',{channel:'sms',subject:'Hello',message:'Hello',memberIds:['m3']})).status,404);const r=await request('/group/groups/g1/communications','leader',{channel:'email',subject:'Hello',message:'Hello',memberIds:['m1']});assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.sent,0);assert.equal(r.body.failed,1);});
    await t.test('group SMS reserves credits and refunds provider failures',async()=>{const body={channel:'sms',subject:'Hello',message:'Hello',memberIds:['m1']};assert.equal((await request('/group/groups/g1/communications','leader',body)).status,402);await sql('tenants').where({id:'a'}).update({smsCredits:1});const r=await request('/group/groups/g1/communications','leader',body);assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.sent,0);assert.equal(r.body.failed,1);assert.equal((await sql('tenants').where({id:'a'}).first()).smsCredits,1);});
    await t.test('admin and accountant record dues; member history, retries, scope and one-time protection', async () => {
      const schedule = await request('/church/dues','finance',{name:'Monthly Welfare',amount:25,currency:'GHS',frequency:'monthly',startDate:'2026-01-01',active:true,recurring:true});
      assert.equal(schedule.status,201,JSON.stringify(schedule.body));
      const due = await sql('member_dues').where({tenantId:'a',name:'Monthly Welfare'}).first();
      await sql('member_dues').insert([{id:'once',tenantId:'a',name:'Annual',amount:50,currency:'GHS',active:true,recurring:false},{id:'foreign-dues',tenantId:'b',name:'Other',amount:25,active:true,recurring:true}]);
      const body = {duesId:due.id,memberId:'m1',amount:25,paidAt:'2026-01-02T12:00:00Z',paymentMethod:'cash',collectionPeriod:'January 2026',requestId:'12345678-1234-4234-8234-123456789012'};
      const saved = await request('/church/dues-payments','finance',body);assert.equal(saved.status,201,JSON.stringify(saved.body));assert.equal(saved.body.data.recordedBy,'finance');assert.equal(saved.body.data.chargeAmount,0);assert.equal(saved.body.data.status,'completed');
      const retry = await request('/church/dues-payments','finance',body);assert.equal(retry.status,201);assert.equal(retry.body.data.id,saved.body.data.id);assert.equal(Number((await sql('member_dues_payments').count('* as n').first())!.n),1);
      assert.equal((await request('/church/dues-payments','finance',{...body,amount:30})).status,409);
      const next = {...body,requestId:'22345678-1234-4234-8234-123456789012',collectionPeriod:'February 2026'};
      assert.equal((await request('/church/dues-payments','admin',next)).status,201);
      assert.equal((await request('/church/dues-payments','member',next)).status,403);
      assert.equal((await request('/church/dues-payments','finance',{...next,memberId:'m3'})).status,404);
      assert.equal((await request('/church/dues-payments','finance',{...next,duesId:'foreign-dues',requestId:'32345678-1234-4234-8234-123456789012'})).status,404);
      assert.equal((await request('/church/dues-payments','finance',{...next,amount:-2})).status,400);
      assert.equal((await request('/church/dues-payments','finance',{...next,amount:25.001})).status,400);
      assert.equal((await request('/church/dues-payments','finance',{...next,paymentMethod:'bank'})).status,400);
      assert.equal((await request('/church/dues-payments','finance',{...next,paidAt:'invalid'})).status,400);
      const once={...body,duesId:'once',amount:50,requestId:'42345678-1234-4234-8234-123456789012'};
      assert.equal((await request('/church/dues-payments','admin',once)).status,201);
      assert.equal((await request('/church/dues-payments','finance',{...once,requestId:'52345678-1234-4234-8234-123456789012'})).status,409);
      assert.equal((await request('/church/dues-payments','finance')).body.data.length,3);
      const history=await request('/member/dues');assert.equal(history.status,200,JSON.stringify(history.body));assert.equal(history.body.payments.length,3);
    });
    await t.test('finance workspace includes dues once, paid expenses only, separate currencies and scoped branding', async () => {
      await sql('member_dues_payments').insert([{id:'fx',tenantId:'b',memberId:'m3',duesId:'foreign-dues',amount:999,currency:'GHS',status:'completed',paidAt:new Date('2026-01-02'),createdAt:new Date('2026-01-02')},{id:'pending',tenantId:'a',memberId:'m1',amount:900,currency:'GHS',status:'pending',createdAt:new Date('2026-01-02')},{id:'usd',tenantId:'a',memberId:'m1',amount:5,currency:'USD',status:'completed',paidAt:new Date('2026-01-02'),createdAt:new Date('2026-01-02')}]);
      await sql('expenses').insert([{id:'janpaid',tenantId:'a',amount:10,currency:'GHS',status:'paid',date:new Date('2026-01-02')},{id:'janpending',tenantId:'a',amount:500,currency:'GHS',status:'approved',date:new Date('2026-01-02')}]);
      const r=await request('/finance/report?from=2026-01-01&to=2026-01-03','finance');assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.dues.length,5);const ghs=r.body.totals.find((v:any)=>v.currency==='GHS');assert.equal(ghs.income,100);assert.equal(ghs.expenses,10);assert.equal(ghs.net,90);assert.equal(r.body.totals.find((v:any)=>v.currency==='USD').income,5);assert.equal(r.body.dues.some((v:any)=>v.id==='fx'),false);assert.equal('notes' in r.body.dues[0],false);
      assert.equal((await request('/finance/identity','finance')).body.name,'Grace Church');assert.equal((await request('/finance/report?from=2026-01-03&to=2026-01-01','finance')).status,400);assert.equal((await request('/finance/report','member')).status,403);
      const opts=await request('/finance/ministry-options','finance');assert.equal(opts.status,200);assert.equal(opts.body.data.some((v:any)=>v.id==='foreign'),false);
    });
    await t.test('expense status edits preserve bank details unless the method is deliberately changed', async () => {
      const create=await request('/church/expenses','finance',{amount:20,currency:'USD',category:'Utilities',paymentMethod:'bank',bankName:'Fixture Bank',transferReference:'BANK-001',status:'pending'});assert.equal(create.status,201,JSON.stringify(create.body));
      const id=create.body.id;assert.equal((await request('/church/expenses/'+id,'finance',{status:'paid'},'PUT')).status,200);const paid=await sql('expenses').where({id}).first();assert.equal(paid.status,'paid');assert.equal(paid.paymentMethod,'bank');assert.equal(paid.transferReference,'BANK-001');assert.equal(paid.bankName,'Fixture Bank');
      assert.equal((await request('/church/expenses/'+id,'finance',{paymentMethod:'cash'},'PUT')).status,200);assert.equal((await sql('expenses').where({id}).first()).status,'paid');assert.equal((await sql('expenses').where({id}).first()).transferReference,null);
    });
    await t.test('giving and dues payments show receipt references and can be corrected or deleted by finance roles', async () => {
      const giving=await request('/church/giving','finance',{amount:10,currency:'GHS',donorName:'Tester',purpose:'Tithe',paymentMethod:'cash'});
      assert.equal(giving.status,201,JSON.stringify(giving.body));
      const givingId=giving.body.id;
      const edited=await request('/church/giving/'+givingId,'finance',{amount:12.5,purpose:'Thanksgiving'},'PUT');
      assert.equal(edited.status,200,JSON.stringify(edited.body));
      assert.equal(Number(edited.body.data.amount),12.5);
      assert.equal(edited.body.data.purpose,'Thanksgiving');
      assert.equal((await request('/church/giving/'+givingId,'member',{amount:2},'PUT')).status,403);
      assert.equal((await request('/church/giving/'+givingId,'member',{},'DELETE')).status,403);
      assert.equal((await request('/church/giving/'+givingId,'finance',{},'DELETE')).status,200);
      assert.equal((await request('/church/giving/'+givingId,'finance',{},'DELETE')).status,404);
      const schedule=await request('/church/dues','finance',{name:'Correction Dues',amount:15,currency:'GHS',frequency:'monthly',startDate:'2026-01-01',active:true,recurring:true});
      assert.equal(schedule.status,201,JSON.stringify(schedule.body));
      const dueId=schedule.body.id;
      const recorded=await request('/church/dues-payments','finance',{memberId:'m1',duesId:dueId,amount:15,paidAt:'2026-01-03T12:00:00Z',paymentMethod:'cash',collectionPeriod:'January 2026',requestId:'62345678-1234-4234-8234-123456789012'});
      assert.equal(recorded.status,201,JSON.stringify(recorded.body));
      const paymentId=recorded.body.data.id;
      const list=await request('/church/dues-payments','finance');
      const listed=list.body.data.find((p:any)=>p.id===paymentId);
      assert.ok(listed.receiptReference, 'dues payment list must carry a receipt reference');
      assert.ok(listed.receiptNumber);
      const payEdited=await request('/church/dues-payments/'+paymentId,'finance',{amount:16,collectionPeriod:'January 2026 corrected'},'PUT');
      assert.equal(payEdited.status,200,JSON.stringify(payEdited.body));
      assert.equal(Number(payEdited.body.data.amount),16);
      assert.equal(payEdited.body.data.collectionPeriod,'January 2026 corrected');
      assert.equal((await request('/church/dues-payments/'+paymentId,'member',{amount:2},'PUT')).status,403);
      assert.equal((await request('/church/dues-payments/'+paymentId,'member',{},'DELETE')).status,403);
      assert.equal((await request('/church/dues-payments/'+paymentId,'admin',{},'DELETE')).status,200);
      assert.equal(await sql('member_dues_payments').where({id:paymentId}).first(),undefined);
    });
    await t.test('admin group assignment promotes only chosen member account and updates access',async()=>{const r=await request('/church/groups/g1','admin',{leaderId:'member'},'PUT');assert.equal(r.status,200,JSON.stringify(r.body));assert.equal((await sql('users').where({uid:'member'}).first()).role,'GROUP_LEADER');const assigned=await request('/group/groups','member');assert.equal(assigned.status,200);assert.deepEqual(assigned.body.data.map((g:any)=>g.id),['g1']);assert.equal((await request('/group/groups/g1/overview','leader')).status,404);});
    await t.test('admin ministry assignment promotes chosen member and grants ministry access',async()=>{
      const invalid=await request('/church/ministries/min2','admin',{leaderId:'finance'},'PUT');
      assert.equal(invalid.status,400,JSON.stringify(invalid.body));
      const r=await request('/church/ministries/min2','admin',{leaderId:'candidate'},'PUT');
      assert.equal(r.status,200,JSON.stringify(r.body));
      const saved=await sql('ministries').where({id:'min2'}).first();
      assert.equal(saved.leaderId,'candidate');
      assert.equal(saved.leaderName,'Ministry Candidate');
      assert.equal((await sql('users').where({uid:'candidate'}).first()).role,'MINISTRY_LEADER');
      const list=await request('/ministry/ministries','candidate');
      assert.equal(list.status,200,JSON.stringify(list.body));
      assert.deepEqual(list.body.map((m:any)=>m.id),['min2']);
    });
  } finally { if(server){server.closeAllConnections();await new Promise<void>(r=>server.close(r));}(db as any).client=original;await sql.destroy();await engine.close(); }
});
