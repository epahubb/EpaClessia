import type { Knex } from 'knex';
import { MAX_PROFILE_PHOTO_BYTES, normalizePortraitBuffer } from './profileImages';

/**
 * Bring portraits written before the 500 KB / white-background rule into line.
 *
 * Runs during startup migrations. It reads only the metadata first, so a church
 * with thousands of members does not transfer every photograph on every boot.
 * A portrait is rewritten only when it is over the limit or is not already a
 * JPEG; images that already comply are left byte-for-byte untouched.
 */
export async function normalizeStoredMemberPhotos(db: Knex): Promise<void> {
  if (!(await db.schema.hasTable('members'))) return;
  const columns = await db('members').columnInfo().catch(() => ({} as Record<string, unknown>));
  if (!Object.prototype.hasOwnProperty.call(columns, 'photo')) return;
  const hasMime = Object.prototype.hasOwnProperty.call(columns, 'photoMimeType');
  const hasUpdated = Object.prototype.hasOwnProperty.call(columns, 'photoUpdatedAt');

  const client = db.client.config.client;
  const lengthExpression = client === 'pg' ? 'octet_length(photo)' : 'length(photo)';
  let candidateQuery = db('members')
    .whereNotNull('photo')
    .select('id')
    .select(db.raw(`${lengthExpression} as bytes`));
  if (hasMime) candidateQuery = candidateQuery.select('photoMimeType');
  const candidates = await candidateQuery.catch(() => [] as any[]);

  let changed = 0;
  for (const row of candidates as any[]) {
    const bytes = Number(row.bytes) || 0;
    const mime = hasMime ? String(row.photoMimeType || '').toLowerCase() : '';
    if (bytes > 0 && bytes <= MAX_PROFILE_PHOTO_BYTES && mime === 'image/jpeg') continue;

    try {
      const stored = await db('members').where({ id: row.id }).select('photo').first();
      if (!stored?.photo) continue;
      const source = Buffer.isBuffer(stored.photo) ? stored.photo : Buffer.from(stored.photo);
      const normalized = await normalizePortraitBuffer(source);
      const updates: any = { photo: normalized.buffer };
      if (hasMime) updates.photoMimeType = normalized.mimeType;
      if (hasUpdated) updates.photoUpdatedAt = new Date();
      await db('members').where({ id: row.id }).update(updates);
      changed += 1;
    } catch (error) {
      // One unreadable legacy image must not stop the application booting.
      console.warn(`Could not normalise member photo ${row.id}:`, (error as Error).message);
    }
  }

  if (changed) console.log(`Normalised ${changed} member photo${changed === 1 ? '' : 's'} to JPEG/white, <=500 KB.`);
}
