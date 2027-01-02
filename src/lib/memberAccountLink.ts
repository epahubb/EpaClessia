const normalizeName = (value: unknown): string =>
  String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

const phoneKey = (value: unknown): string => {
  const digits = String(value ?? '').replace(/\D/g, '');
  // Ghana numbers are commonly written locally (054...) or internationally
  // (+233 54...); compare both as the same local number.
  if (digits.startsWith('233') && digits.length === 12) return `0${digits.slice(3)}`;
  return digits;
};

/**
 * Finds a church member record that clearly belongs to an account whose
 * explicit link is missing.
 *
 * Old or duplicate portal accounts sometimes exist without `users.memberId`
 * or `members.portalUserUid`. Matching on the same phone number AND full name
 * is strict enough to avoid assigning someone else's record while still
 * rescuing legitimate accounts such as a leader whose member record predates
 * their portal login.
 */
export function findMemberRecordForAccount(account: any, members: any[]): any | null {
  const phone = phoneKey(account?.phone);
  const name = normalizeName(account?.name || `${account?.firstName || ''} ${account?.lastName || ''}`);
  if (!phone || !name) return null;
  const matches = (members || []).filter((member) => {
    const memberName = normalizeName(`${member?.firstName || ''} ${member?.lastName || ''}`);
    return phoneKey(member?.phone) === phone && memberName === name;
  });
  return matches.length === 1 ? matches[0] : null;
}
