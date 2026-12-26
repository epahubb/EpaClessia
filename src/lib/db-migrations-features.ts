import { migrateOperations } from './operationsMigration';
import { migrateMemberIds } from './memberIds';
import { normalizeStoredMemberPhotos } from './memberPhotoMaintenance';
import { repairMinistryMemberLinks } from './ministryMemberLinks';
import { repairMinistryLeaderLinks } from './ministryLeaderLinks';
import type { Knex } from 'knex';

/**
 * Additive schema migrations for the newer product features.
 *
 * Kept apart from `db-init.ts` so the original table definitions stay readable,
 * and written defensively: every step checks for the table/column first, so the
 * whole file is safe to run on an existing production database and safe to run
 * repeatedly (it is executed on every boot).
 */

/** Adds a column only when the table exists and the column does not. */
async function addColumn(
  db: Knex,
  table: string,
  column: string,
  build: (t: Knex.AlterTableBuilder) => void,
): Promise<void> {
  if (!(await db.schema.hasTable(table))) return;
  if (await db.schema.hasColumn(table, column)) return;
  await db.schema.alterTable(table, (t) => build(t));
  console.log(`Column "${table}.${column}" added.`);
}

/**
 * The fields a user fills in when a payment did not happen in cash: mobile
 * money, bank transfer and card all need a traceable reference so the finance
 * team can reconcile the record against a statement later.
 */
async function addPaymentDetailColumns(db: Knex, table: string): Promise<void> {
  await addColumn(db, table, 'transactionId', (t) => t.string('transactionId'));
  await addColumn(db, table, 'senderName', (t) => t.string('senderName'));
  await addColumn(db, table, 'senderNumber', (t) => t.string('senderNumber'));
  await addColumn(db, table, 'mobileMoneyNetwork', (t) => t.string('mobileMoneyNetwork'));
  await addColumn(db, table, 'bankName', (t) => t.string('bankName'));
  await addColumn(db, table, 'bankAccountName', (t) => t.string('bankAccountName'));
  await addColumn(db, table, 'bankAccountNumber', (t) => t.string('bankAccountNumber'));
  await addColumn(db, table, 'bankBranch', (t) => t.string('bankBranch'));
  await addColumn(db, table, 'transferReference', (t) => t.string('transferReference'));
  await addColumn(db, table, 'cardLastFour', (t) => t.string('cardLastFour'));
  await addColumn(db, table, 'cardHolderName', (t) => t.string('cardHolderName'));
  await addColumn(db, table, 'authorizationCode', (t) => t.string('authorizationCode'));
  await addColumn(db, table, 'paymentDate', (t) => t.timestamp('paymentDate'));
  await addColumn(db, table, 'paymentNotes', (t) => t.text('paymentNotes'));
}

/** Columns recording what the platform took from a transaction. */
async function addChargeColumns(db: Knex, table: string): Promise<void> {
  await addColumn(db, table, 'chargeAmount', (t) => t.decimal('chargeAmount', 12, 2).defaultTo(0));
  await addColumn(db, table, 'netAmount', (t) => t.decimal('netAmount', 12, 2));
  await addColumn(db, table, 'chargeBearer', (t) => t.string('chargeBearer'));
}

/**
 * Columns tying a member to their portal login.
 *
 * The member portal previously matched the signed-in user to a member row by
 * email alone. That silently broke for anyone whose portal email differed from
 * the address on their member record, and for two members sharing a family
 * address. An explicit link is stored in both directions instead, and the email
 * match is kept only as a fallback for accounts created before this existed.
 */
async function addMemberPortalColumns(db: Knex): Promise<void> {
  // Username/password member accounts do not require a contact email.
  // Existing email uniqueness is retained; PostgreSQL/MySQL allow multiple NULLs.
  if (await db.schema.hasTable('users')) {
    const info = await db('users').columnInfo();
    if (info.email && !info.email.nullable) {
      await db.schema.alterTable('users', t => { t.string('email').nullable().alter(); });
    }
  }
  await addColumn(db, 'users', 'memberId', (t) => t.string('memberId'));
  await addColumn(db, 'members', 'portalUserUid', (t) => t.string('portalUserUid'));
  await addColumn(db, 'members', 'portalInvitedAt', (t) => t.timestamp('portalInvitedAt'));
  // Set when the member has signed in and chosen their own password, so the
  // admin can see who is still on a temporary one.
  await addColumn(db, 'members', 'portalPasswordSetAt', (t) => t.timestamp('portalPasswordSetAt'));
  await addColumn(db, 'users', 'mustChangePassword', (t) => t.boolean('mustChangePassword'));

  // A member may sign in with a username the church chose for them, or with
  // their email address. Stored folded to lower case: usernames are matched
  // case-insensitively, so "Ama" and "ama" must not become two accounts.
  await addColumn(db, 'users', 'username', (t) => t.string('username'));

  // Email verification. The account exists but cannot sign in until either the
  // member clicks the link or the church activates it by hand.
  await addColumn(db, 'users', 'verificationToken', (t) => t.string('verificationToken'));
  await addColumn(db, 'users', 'verificationExpiresAt', (t) => t.timestamp('verificationExpiresAt'));
  await addColumn(db, 'users', 'verifiedAt', (t) => t.timestamp('verifiedAt'));
  /** 'member' when the member used the link, 'church' when an admin activated it. */
  await addColumn(db, 'users', 'verifiedBy', (t) => t.string('verifiedBy'));

  await addColumn(db, 'members', 'portalUsername', (t) => t.string('portalUsername'));
  await addColumn(db, 'members', 'portalStatus', (t) => t.string('portalStatus'));
}

/**
 * The one group a member belongs to.
 *
 * Distinct from ministries on purpose. A member may serve in several ministries
 * (choir and ushers), but belongs to exactly one group -- a cell, zone or house
 * fellowship -- which is why this is a single column on the member rather than
 * a join table. Modelling it as a join table would allow a state the church
 * says cannot exist, and every report would then have to pick a winner.
 */
async function addGroupTables(db: Knex): Promise<void> {
  if (!(await db.schema.hasTable('church_groups'))) {
    await db.schema.createTable('church_groups', (t) => {
      t.string('id').primary();
      t.string('tenantId');
      t.string('name').notNullable();
      t.text('description');
      t.string('leaderId');
      t.string('leaderName');
      t.string('meetingDay');
      t.string('meetingTime');
      t.string('location');
      t.integer('sortOrder').defaultTo(0);
      t.boolean('active').defaultTo(true);
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId']);
    });
  }

  // The id is authoritative; the name is denormalised so a member list or an
  // exported register still reads correctly without a join.
  await addColumn(db, 'members', 'groupId', (t) => t.string('groupId'));
  await addColumn(db, 'members', 'groupName', (t) => t.string('groupName'));
}

/**
 * The recording points behind the statistical returns.
 *
 * Every figure on a return is counted from records kept as part of doing the
 * work -- a member's baptism date, a logged visit, a payment -- rather than from
 * a number typed onto the sheet. This migration creates the places those facts
 * live.
 *
 * The alternative, storing period totals, is less work and much worse: a typed
 * total cannot be audited, cannot be partly corrected, and cannot answer “which
 * baptisms were those?”. Counting from the records means the sheet and the
 * register can never disagree.
 */
async function addStatisticsTables(db: Knex): Promise<void> {
  /* ---- Spiritual milestones on the member record ------------------ */
  // Dates rather than flags, because the return needs to know which period each
  // milestone fell into. A boolean “baptised” could never be counted for a
  // period at all.
  await addColumn(db, 'members', 'convertDate', (t) => t.timestamp('convertDate'));
  await addColumn(db, 'members', 'waterBaptismDate', (t) => t.timestamp('waterBaptismDate'));
  await addColumn(db, 'members', 'holySpiritBaptismDate', (t) => t.timestamp('holySpiritBaptismDate'));
  await addColumn(db, 'members', 'transferInDate', (t) => t.timestamp('transferInDate'));
  await addColumn(db, 'members', 'transferredFrom', (t) => t.string('transferredFrom'));
  await addColumn(db, 'members', 'transferOutDate', (t) => t.timestamp('transferOutDate'));
  await addColumn(db, 'members', 'transferredTo', (t) => t.string('transferredTo'));
  await addColumn(db, 'members', 'dateOfDeath', (t) => t.timestamp('dateOfDeath'));
  // Who is credited with winning this convert. This is what makes “souls won”
  // countable per unit: the figure follows the member who did the winning, not
  // the unit the convert happened to join.
  await addColumn(db, 'members', 'wonByMemberId', (t) => t.string('wonByMemberId'));
  await addColumn(db, 'members', 'wonByName', (t) => t.string('wonByName'));

  /* ---- Status history --------------------------------------------- */
  // Transfers out, deaths, backsliding and restoration are all changes of
  // standing. A member record only holds their standing now, so the return
  // needs the moment it changed -- otherwise a member who died in March would
  // still be counted as a death in every later period.
  if (!(await db.schema.hasTable('member_status_history'))) {
    await db.schema.createTable('member_status_history', (t) => {
      t.string('id').primary();
      t.string('tenantId');
      t.string('memberId').notNullable();
      t.string('memberName');
      // 'membership' for the register status, 'engagement' for attendance-based
      // classification. Kept apart so a backslider is not confused with a
      // transfer.
      t.string('kind').notNullable();
      t.string('fromStatus');
      t.string('toStatus').notNullable();
      t.timestamp('changedAt').notNullable();
      t.string('changedBy');
      t.text('notes');
      // The unit the member belonged to at the time. Copied in so a return for
      // last year still reflects who was in the unit then, rather than being
      // rewritten by a later change of group.
      t.string('groupId');
      t.text('ministryIds');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'memberId']);
      t.index(['tenantId', 'kind', 'toStatus']);
      t.index(['tenantId', 'changedAt']);
    });
    console.log('Table "member_status_history" created.');
  }

  /* ---- Visitation log --------------------------------------------- */
  // Visits by the presiding elder and by ministers. Logged as the pastoral
  // record it already is, and counted from there.
  if (!(await db.schema.hasTable('pastoral_visits'))) {
    await db.schema.createTable('pastoral_visits', (t) => {
      t.string('id').primary();
      t.string('tenantId');
      t.timestamp('visitDate').notNullable();
      // Who paid the visit: presiding_elder | minister | pastor | elder | other.
      // The first two are what the return counts; the rest are recorded because
      // the church wants the pastoral record regardless.
      t.string('visitorRole').notNullable();
      t.string('visitorName');
      t.string('purpose');
      t.text('notes');
      // A visit may be to a unit, to a member, or to both.
      t.string('unitType');
      t.string('unitId');
      t.string('unitName');
      t.string('memberId');
      t.string('memberName');
      t.string('recordedBy');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'visitDate']);
      t.index(['tenantId', 'unitType', 'unitId']);
      t.index(['tenantId', 'visitorRole']);
    });
    console.log('Table "pastoral_visits" created.');
  }

  /* ---- Interventional support on the expense record --------------- */
  // Support given to a member is money leaving the church, so it belongs in
  // finance and is counted from there. Marking the expense and naming the
  // beneficiary is what lets the figure be attributed to a unit.
  await addColumn(db, 'expenses', 'supportType', (t) => t.string('supportType'));
  await addColumn(db, 'expenses', 'beneficiaryMemberId', (t) => t.string('beneficiaryMemberId'));
  await addColumn(db, 'expenses', 'beneficiaryName', (t) => t.string('beneficiaryName'));

  /* ---- Communion services ----------------------------------------- */
  // The Lord's Supper figure is attendance at communion services, so a service
  // needs to be identifiable as one.
  await addColumn(db, 'events', 'isCommunion', (t) => t.boolean('isCommunion').defaultTo(false));

  // Meetings held is counted from logged attendance sessions, which need to be
  // attributable to a group as well as to a ministry.
  await addColumn(db, 'ministry_attendance', 'unitType', (t) => t.string('unitType'));
  await addColumn(db, 'ministry_attendance', 'updatedAt', (t) => t.timestamp('updatedAt'));
}

/**
 * Columns for the extended member record used by traditions that ask for it
 * (see denominations.ts). Added for every church rather than only the ones that
 * currently show them: a superadmin can change a church's denomination at any
 * time, and a column that appears only after a denomination switch would make
 * that change fail at the worst moment.
 */
async function addExtendedMemberColumns(db: Knex): Promise<void> {
  // Office held in the church, chosen from the offices set up in Settings.
  await addColumn(db, 'members', 'office', (t) => t.string('office'));

  // Education. Entries are JSON text because they are only ever read back with
  // the member, never queried across members.
  await addColumn(db, 'members', 'isEducated', (t) => t.boolean('isEducated'));
  await addColumn(db, 'members', 'education', (t) => t.text('education'));

  // Spouse. `spouseMemberId` is set when the spouse is also a member here,
  // which is what links the two records together.
  await addColumn(db, 'members', 'spouseName', (t) => t.string('spouseName'));
  await addColumn(db, 'members', 'spouseMemberId', (t) => t.string('spouseMemberId'));
  await addColumn(db, 'members', 'spousePhone', (t) => t.string('spousePhone'));
  await addColumn(db, 'members', 'spouseEmail', (t) => t.string('spouseEmail'));
  await addColumn(db, 'members', 'spouseAddress', (t) => t.text('spouseAddress'));
  await addColumn(db, 'members', 'spouseOccupation', (t) => t.string('spouseOccupation'));
  await addColumn(db, 'members', 'spouseDateOfBirth', (t) => t.timestamp('spouseDateOfBirth'));
  await addColumn(db, 'members', 'spouseDetails', (t) => t.text('spouseDetails'));
  await addColumn(db, 'members', 'weddingDate', (t) => t.timestamp('weddingDate'));

  // A child who is also a member points back at their parent's record, so the
  // link is visible from the child's profile too, not only the parent's.
  await addColumn(db, 'members', 'parentMemberId', (t) => t.string('parentMemberId'));

  // Children, including dedication.
  await addColumn(db, 'members', 'hasChildren', (t) => t.boolean('hasChildren'));
  await addColumn(db, 'members', 'children', (t) => t.text('children'));

  // Medical details, kept in one JSON column so a church that never fills them
  // in carries no extra empty columns on every member row.
  await addColumn(db, 'members', 'medical', (t) => t.text('medical'));

  // Offices a church can assign, spelt out by the church admin in Settings.
  if (!(await db.schema.hasTable('church_offices'))) {
    await db.schema.createTable('church_offices', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.string('name').notNullable();
      t.text('description');
      t.integer('sortOrder').defaultTo(0);
      t.boolean('active').defaultTo(true);
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId']);
    });
    console.log('Table "church_offices" created.');
  }
}

/**
 * Church registers: the new converts class and the marriage register.
 *
 * Only these two need tables of their own. Baptisms, transfers and deaths are
 * already facts on the member's record and in the status history, so the
 * registers for those write there rather than keeping a second copy that could
 * disagree with the statistical return.
 */
async function addRegisterTables(db: Knex): Promise<void> {
  // Marital standing, so the marriage register can set it on both parties.
  await addColumn(db, 'members', 'maritalStatus', (t) => t.string('maritalStatus'));

  // Particulars of a death that belong to the member, not to a return.
  await addColumn(db, 'members', 'causeOfDeath', (t) => t.string('causeOfDeath'));
  await addColumn(db, 'members', 'funeralDate', (t) => t.timestamp('funeralDate'));

  // Who officiated, and where. Written by whichever register applies.
  await addColumn(db, 'members', 'baptismOfficiant', (t) => t.string('baptismOfficiant'));
  await addColumn(db, 'members', 'baptismVenue', (t) => t.string('baptismVenue'));
  await addColumn(db, 'members', 'holySpiritOccasion', (t) => t.string('holySpiritOccasion'));

  // The new converts class. The date of conversion itself stays on the member
  // record, where the return counts it; this table is the class around it.
  if (!(await db.schema.hasTable('convert_classes'))) {
    await db.schema.createTable('convert_classes', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.string('memberId').notNullable();
      t.string('memberName');
      t.string('className');
      t.timestamp('startDate');
      t.timestamp('completedDate');
      // 'enrolled' until a completion date is entered, then 'completed'.
      t.string('status').defaultTo('enrolled');
      t.string('counsellorName');
      t.text('notes');
      t.string('recordedBy');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'memberId']);
      t.index(['tenantId', 'status']);
    });
    console.log('Table "convert_classes" created.');
  }

  // The marriage register. A marriage is not a fact about one member, so unlike
  // the baptisms it needs a row of its own that names both parties.
  if (!(await db.schema.hasTable('marriages'))) {
    await db.schema.createTable('marriages', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.timestamp('weddingDate');
      t.string('memberId');
      t.string('memberName');
      // Set only when the spouse is also a member here, which is what links
      // the two records to each other.
      t.string('spouseMemberId');
      t.string('spouseName');
      t.string('marriageType');
      t.string('officiantName');
      t.string('venue');
      t.text('notes');
      t.string('recordedBy');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'weddingDate']);
      t.index(['tenantId', 'memberId']);
    });
    console.log('Table "marriages" created.');
  }
}

/**
 * The rest of the registers: births, children's dedications, changes of office,
 * the class list behind the converts dropdown, and the papers attached to an
 * entry.
 *
 * Births, dedications and office changes each need a table because none of them
 * is a single fact about a single member. A birth concerns a child who may have
 * no record of their own; an office change is a history, and a member's record
 * can only ever hold the office they hold now.
 */
async function addRegisterExtras(db: Knex): Promise<void> {
  // The classes a church runs, so the converts register offers a dropdown
  // instead of asking every secretary to spell the same intake differently.
  if (!(await db.schema.hasTable('convert_class_groups'))) {
    await db.schema.createTable('convert_class_groups', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.string('name').notNullable();
      t.text('description');
      t.timestamp('startDate');
      t.timestamp('endDate');
      t.integer('sortOrder').defaultTo(0);
      t.boolean('active').defaultTo(true);
      t.string('createdBy');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'active']);
    });
    console.log('Table "convert_class_groups" created.');
  }

  // A convert now points at a class from that list, and at the member teaching
  // it, rather than holding typed-in text for either.
  await addColumn(db, 'convert_classes', 'convertClassId', (t) => t.string('convertClassId'));
  await addColumn(db, 'convert_classes', 'counsellorMemberId', (t) =>
    t.string('counsellorMemberId'),
  );

  // How far the baptism certificate has got. Filing a baptism starts this at
  // 'processing'; attaching the certificate advances it to 'delivered'.
  await addColumn(db, 'members', 'baptismCertificateStatus', (t) =>
    t.string('baptismCertificateStatus'),
  );
  await addColumn(db, 'members', 'baptismCertificateUpdatedAt', (t) =>
    t.timestamp('baptismCertificateUpdatedAt'),
  );

  // Papers attached to an entry: letters of transfer, certificates, permits.
  // Held as bytes in the row, the same way member photographs already are, so a
  // church running this on one database has nothing else to back up.
  if (!(await db.schema.hasTable('register_documents'))) {
    await db.schema.createTable('register_documents', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      // Which register and which entry within it. `entryId` is a member id for
      // the registers kept on the member record, and a row id for the others.
      t.string('register').notNullable();
      t.string('entryId').notNullable();
      t.string('memberId');
      t.string('kind');
      t.string('fileName');
      t.string('mimeType');
      t.integer('bytes');
      t.binary('content');
      t.string('uploadedBy');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'register', 'entryId']);
      t.index(['tenantId', 'memberId']);
    });
    console.log('Table "register_documents" created.');
  }

  // Births. The child is also written onto the parent's record, which is what
  // lets a dedication later on be entered against a child already known.
  if (!(await db.schema.hasTable('births'))) {
    await db.schema.createTable('births', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.string('childName');
      t.timestamp('dateOfBirth');
      t.string('gender');
      t.string('parentMemberId');
      t.string('parentName');
      t.string('secondParentMemberId');
      t.string('secondParentName');
      t.string('placeOfBirth');
      t.text('notes');
      t.string('recordedBy');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'dateOfBirth']);
      t.index(['tenantId', 'parentMemberId']);
    });
    console.log('Table "births" created.');
  }

  // Children presented to the Lord.
  if (!(await db.schema.hasTable('dedications'))) {
    await db.schema.createTable('dedications', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.string('childName');
      t.timestamp('childDateOfBirth');
      t.timestamp('dedicationDate');
      t.string('parentMemberId');
      t.string('parentName');
      t.string('officiantName');
      t.string('venue');
      t.text('notes');
      t.string('recordedBy');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'dedicationDate']);
      t.index(['tenantId', 'parentMemberId']);
    });
    console.log('Table "dedications" created.');
  }

  // Promotions and demotions. One table with a `kind`, because they are the same
  // event read in two directions, and a member's history should read in order
  // whichever way each step went.
  if (!(await db.schema.hasTable('office_changes'))) {
    await db.schema.createTable('office_changes', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.string('memberId').notNullable();
      t.string('memberName');
      t.string('kind');
      t.string('fromOffice');
      t.string('toOffice');
      t.timestamp('effectiveDate');
      t.string('reason');
      t.string('approvedBy');
      t.text('notes');
      t.string('recordedBy');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'effectiveDate']);
      t.index(['tenantId', 'memberId']);
      t.index(['tenantId', 'kind']);
    });
    console.log('Table "office_changes" created.');
  }
}

async function addMinistryJoinRequests(db: Knex): Promise<void> {
  if (await db.schema.hasTable('ministry_join_requests')) return;
  await db.schema.createTable('ministry_join_requests', (t) => {
    t.string('id').primary();
    t.string('tenantId').notNullable();
    t.string('memberId').notNullable();
    t.string('ministryId').notNullable();
    t.string('status').notNullable().defaultTo('pending'); // pending, approved, rejected, cancelled
    t.timestamp('requestedAt').defaultTo(db.fn.now());
    t.timestamp('decidedAt');
    t.string('decidedBy');
    t.timestamp('createdAt').defaultTo(db.fn.now());
    t.timestamp('updatedAt').defaultTo(db.fn.now());
    t.index(['tenantId', 'ministryId', 'status']);
    t.index(['tenantId', 'memberId', 'status']);
  });
  console.log('Table "ministry_join_requests" created.');
}

export async function applyFeatureMigrations(db: Knex): Promise<void> {
  await addExtendedMemberColumns(db);
  await addMemberPortalColumns(db);
  await addGroupTables(db);
  await addStatisticsTables(db);
  await addRegisterTables(db);
  await addRegisterExtras(db);
  await addMinistryJoinRequests(db);
  /* ---------------------------------------------------------------- */
  /* Denomination: decides which portal the church admin gets         */
  /* ---------------------------------------------------------------- */
  // Churches registered before this existed keep a null value, which resolves
  // to the default portal, so no existing church loses anything.
  await addColumn(db, 'tenants', 'denomination', (t) => t.string('denomination'));

  /* ---------------------------------------------------------------- */
  /* Events: guarantee every column the create endpoint writes exists */
  /* ---------------------------------------------------------------- */
  // Databases created by older builds of this app are missing some of these,
  // which is what produced the opaque "Failed to create event." error: the
  // insert referenced a column the table did not have.
  await addColumn(db, 'events', 'description', (t) => t.text('description'));
  await addColumn(db, 'events', 'location', (t) => t.string('location'));
  await addColumn(db, 'events', 'endTime', (t) => t.timestamp('endTime'));
  await addColumn(db, 'events', 'category', (t) => t.string('category').defaultTo('service'));
  await addColumn(db, 'events', 'createdBy', (t) => t.string('createdBy'));
  await addColumn(db, 'events', 'isRecurring', (t) => t.boolean('isRecurring').defaultTo(false));
  await addColumn(db, 'events', 'recurrenceRule', (t) => t.string('recurrenceRule'));
  await addColumn(db, 'events', 'serviceScheduleId', (t) => t.string('serviceScheduleId'));

  // Service schedules gained the same free-text extras as events.
  await addColumn(db, 'service_schedules', 'description', (t) => t.text('description'));
  await addColumn(db, 'service_schedules', 'active', (t) => t.boolean('active').defaultTo(true));

  /* ---------------------------------------------------------------- */
  /* Payment method details on money records                          */
  /* ---------------------------------------------------------------- */
  for (const table of ['donations', 'pledges', 'expenses']) {
    await addPaymentDetailColumns(db, table);
  }
  // Pledges previously had no payment method at all, so there was nothing to
  // branch the mobile-money / bank-transfer detail fields on.
  await addColumn(db, 'pledges', 'paymentMethod', (t) => t.string('paymentMethod').defaultTo('cash'));

  /* ---------------------------------------------------------------- */
  /* Transaction charges                                              */
  /* ---------------------------------------------------------------- */
  for (const table of ['donations', 'sms_purchases', 'invoices', 'member_dues_payments']) {
    await addChargeColumns(db, table);
  }
  // SMS bundles are billed by the platform, so record what was actually taken
  // and which gateway account collected it.
  await addColumn(db, 'sms_purchases', 'totalAmount', (t) => t.decimal('totalAmount', 12, 2));
  await addColumn(db, 'member_dues_payments', 'totalAmount', (t) => t.decimal('totalAmount', 12, 2));
  await addColumn(db, 'member_dues_payments', 'currency', (t) => t.string('currency').defaultTo('GHS'));
  for (const table of ['donations', 'member_dues_payments']) {
    await addColumn(db, table, 'serviceChargeStatus', (t) => t.string('serviceChargeStatus'));
    await addColumn(db, table, 'serviceChargeSettlementId', (t) => t.string('serviceChargeSettlementId'));
  }
  await addColumn(db, 'sms_purchases', 'gatewayProvider', (t) => t.string('gatewayProvider'));
  await addColumn(db, 'sms_purchases', 'purchasedBy', (t) => t.string('purchasedBy'));
  await addColumn(db, 'invoices', 'paymentReference', (t) => t.string('paymentReference'));

  /* ---------------------------------------------------------------- */
  /* Church settings ownership                                        */
  /* ---------------------------------------------------------------- */
  // Sections provisioned centrally are stamped so the church UI can explain
  // who configured them and when.
  await addColumn(db, 'church_settings', 'managedBy', (t) => t.string('managedBy').defaultTo('church'));
  await addColumn(db, 'church_settings', 'updatedBy', (t) => t.string('updatedBy'));

  /* ---------------------------------------------------------------- */
  /* Member engagement classification                                 */
  /* ---------------------------------------------------------------- */
  await addColumn(db, 'members', 'engagementStatus', (t) => t.string('engagementStatus'));
  await addColumn(db, 'members', 'engagementReason', (t) => t.string('engagementReason'));
  await addColumn(db, 'members', 'engagementUpdatedAt', (t) => t.timestamp('engagementUpdatedAt'));
  await addColumn(db, 'members', 'lastAttendanceAt', (t) => t.timestamp('lastAttendanceAt'));
  await addColumn(db, 'members', 'attendanceCount', (t) => t.integer('attendanceCount').defaultTo(0));
  // Set by an admin to freeze a member's label (e.g. a member on a long trip
  // should not be auto-flagged as a backslider).
  await addColumn(db, 'members', 'engagementLocked', (t) => t.boolean('engagementLocked').defaultTo(false));

  /* ---------------------------------------------------------------- */
  /* Member soft delete                                               */
  /* ---------------------------------------------------------------- */
  // A deleted member disappears from every church workspace, but the row is
  // kept so a super admin can restore it or purge it permanently.
  await addColumn(db, 'members', 'deletedAt', (t) => t.timestamp('deletedAt'));
  await addColumn(db, 'members', 'deletedBy', (t) => t.string('deletedBy'));

  /* ---------------------------------------------------------------- */
  /* Church-defined giving / finance purposes                         */
  /* ---------------------------------------------------------------- */
  if (!(await db.schema.hasTable('finance_purposes'))) {
    await db.schema.createTable('finance_purposes', (t) => {
      t.string('id').primary();
      t.string('tenantId').references('id').inTable('tenants');
      t.string('name').notNullable();
      t.string('category').defaultTo('giving'); // giving, pledge, expense
      t.text('description');
      t.boolean('active').defaultTo(true);
      t.string('createdBy');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'category']);
    });
    console.log('Table "finance_purposes" created.');
  }

  /* ---------------------------------------------------------------- */
  /* Inventory categories typed by the church                         */
  /* ---------------------------------------------------------------- */
  if (!(await db.schema.hasTable('inventory_categories'))) {
    await db.schema.createTable('inventory_categories', (t) => {
      t.string('id').primary();
      t.string('tenantId').references('id').inTable('tenants');
      t.string('name').notNullable();
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId']);
    });
    console.log('Table "inventory_categories" created.');
  }

  /* ---------------------------------------------------------------- */
  /* Absence follow-up questionnaires                                 */
  /* ---------------------------------------------------------------- */
  if (!(await db.schema.hasTable('absence_surveys'))) {
    await db.schema.createTable('absence_surveys', (t) => {
      t.string('id').primary();
      t.string('tenantId').references('id').inTable('tenants');
      t.string('memberId').notNullable();
      t.string('memberName');
      t.string('eventId');
      t.string('eventName');
      // Unguessable token in the questionnaire link. This is the only
      // credential a member needs, so it is indexed unique and single-purpose.
      t.string('token').notNullable().unique();
      t.string('status').defaultTo('sent'); // sent, responded, expired
      t.string('smsStatus');
      t.string('emailStatus');
      t.string('phone');
      t.string('email');
      t.string('reasonCategory');
      t.text('reason');
      t.string('needsFollowUp');
      t.integer('daysAbsent');
      t.timestamp('sentAt').defaultTo(db.fn.now());
      t.timestamp('respondedAt');
      t.timestamp('expiresAt');
      t.string('createdBy');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'status']);
      t.index(['memberId']);
    });
    console.log('Table "absence_surveys" created.');
  }
  /* ---------------------------------------------------------------- */
  /* Meeting minutes                                                  */
  /* ---------------------------------------------------------------- */
  // Minutes are a first-class record, not a note on an event: a secretary or
  // leader writes them once, they are approved, and they are printed with the
  // church's own letterhead. Keeping them in their own table means they can be
  // listed, searched and printed years later.
  if (!(await db.schema.hasTable('minutes'))) {
    await db.schema.createTable('minutes', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.string('title').notNullable();
      // church | ministry | department | group
      t.string('scopeType').defaultTo('church');
      t.string('scopeId');
      // Snapshot of the unit name, so a renamed or retired unit still reads
      // correctly in an old minute.
      t.string('scopeName');
      t.string('meetingType');
      t.timestamp('meetingDate');
      t.string('venue');
      t.string('chairperson');
      t.string('secretary');
      t.text('attendees');
      t.text('absentees');
      t.text('agenda');
      t.text('content');
      t.text('resolutions');
      t.string('status').defaultTo('draft'); // draft | final
      t.string('createdBy');
      t.string('createdByName');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.timestamp('updatedAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'meetingDate']);
      t.index(['tenantId', 'scopeType', 'scopeId']);
    });
    console.log('Table "minutes" created.');
  }

  /* ---------------------------------------------------------------- */
  /* Event lifecycle + audience scoping                                 */
  /* ---------------------------------------------------------------- */
  // Events can be church-wide (no ministryId/groupId), ministry/department
  // scoped, or group scoped. Cancelling preserves the record for history and
  // separates it from an active upcoming event.
  await addColumn(db, 'events', 'status', (t) => t.string('status').defaultTo('scheduled'));
  await addColumn(db, 'events', 'cancelledAt', (t) => t.timestamp('cancelledAt'));
  await addColumn(db, 'events', 'cancelledBy', (t) => t.string('cancelledBy'));
  await addColumn(db, 'events', 'groupId', (t) => t.string('groupId'));

  /* ---------------------------------------------------------------- */
  /* Tasks: assigned member, report, comments and completion trail      */
  /* ---------------------------------------------------------------- */
  await addColumn(db, 'ministry_tasks', 'assigneeMemberId', (t) => t.string('assigneeMemberId'));
  await addColumn(db, 'ministry_tasks', 'createdByName', (t) => t.string('createdByName'));
  await addColumn(db, 'ministry_tasks', 'report', (t) => t.text('report'));
  await addColumn(db, 'ministry_tasks', 'completedBy', (t) => t.string('completedBy'));
  await addColumn(db, 'ministry_tasks', 'reopenedAt', (t) => t.timestamp('reopenedAt'));

  if (!(await db.schema.hasTable('task_comments'))) {
    await db.schema.createTable('task_comments', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.string('taskId').notNullable();
      t.string('authorId');
      t.string('authorName');
      t.string('authorRole');
      t.text('body').notNullable();
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'taskId']);
    });
    console.log('Table "task_comments" created.');
  }

  /* ---------------------------------------------------------------- */
  /* Prayer request updates (member corrections after prayer begins)    */
  /* ---------------------------------------------------------------- */
  // Timestamp when the member marked their own request Answered.
  await addColumn(db, 'prayer_requests', 'answeredAt', (t) => t.timestamp('answeredAt'));
  if (!(await db.schema.hasTable('prayer_updates'))) {
    await db.schema.createTable('prayer_updates', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.string('prayerId').notNullable();
      t.string('authorId');
      t.string('authorName');
      t.text('body').notNullable();
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'prayerId']);
    });
    console.log('Table "prayer_updates" created.');
  }

  /* ---------------------------------------------------------------- */
  /* Web Push subscriptions (Android / iOS installed PWA)               */
  /* ---------------------------------------------------------------- */
  if (!(await db.schema.hasTable('push_subscriptions'))) {
    await db.schema.createTable('push_subscriptions', (t) => {
      t.string('id').primary();
      t.string('tenantId').notNullable();
      t.string('userId').notNullable();
      t.string('endpoint', 512).notNullable();
      t.string('p256dh').notNullable();
      t.string('auth').notNullable();
      t.string('userAgent');
      t.timestamp('createdAt').defaultTo(db.fn.now());
      t.timestamp('updatedAt').defaultTo(db.fn.now());
      t.index(['tenantId', 'userId']);
    });
    console.log('Table "push_subscriptions" created.');
  }

  await repairMinistryMemberLinks(db);
  await repairMinistryLeaderLinks(db);
  await normalizeStoredMemberPhotos(db);
  await migrateMemberIds(db);
  await migrateOperations(db);
}
