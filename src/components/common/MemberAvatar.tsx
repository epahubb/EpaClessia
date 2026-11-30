import React from 'react';
import { Avatar, Skeleton, type SxProps, type Theme } from '@mui/material';
import useAuthedImage from '../../hooks/useAuthedImage';

/**
 * A member's photograph, attached to their name wherever a member is shown.
 *
 * Member photographs live behind an authenticated endpoint, so they cannot be
 * used as a plain <img src>. This component fetches them with the signed-in
 * client and falls back to the member's initial while loading, when no picture
 * has been stored, or if the request fails.
 *
 * `hasPhoto` is an optimisation, not a requirement: when a list does not know
 * whether a portrait exists it simply omits the prop and the photo endpoint is
 * tried. Passing `hasPhoto={false}` skips the request for lists that do know.
 */
export type MemberAvatarProps = {
  memberId?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  /** Optional legacy URL/data URL, used when no stored portrait exists. */
  photoUrl?: string | null;
  /** True/false when the list already knows; omit to try the endpoint. */
  hasPhoto?: boolean | null;
  /** Override the default church member photo endpoint (e.g. member directory). */
  photoPath?: string | null;
  size?: number;
  sx?: SxProps<Theme>;
  /** Accessible label; defaults to the member's name. */
  alt?: string;
  /** Optional text shown when there is no photo (e.g. two initials). */
  fallbackText?: string;
};

const MemberAvatar: React.FC<MemberAvatarProps> = ({
  memberId,
  firstName,
  lastName,
  photoUrl,
  hasPhoto,
  photoPath,
  size = 32,
  sx,
  alt,
  fallbackText,
}) => {
  const shouldTryStored = Boolean(memberId) && hasPhoto !== false;
  const { url, loading } = useAuthedImage(
    photoPath !== undefined
      ? photoPath
      : shouldTryStored
        ? `/church/members/${encodeURIComponent(String(memberId))}/photo`
        : null,
  );

  const source = photoUrl || url || undefined;
  const name = [firstName, lastName].filter(Boolean).join(' ').trim();
  const initial = (firstName || lastName || '?').charAt(0).toUpperCase();

  if (!source && loading) {
    return <Skeleton variant="circular" width={size} height={size} sx={sx} />;
  }

  return (
    <Avatar
      src={source}
      alt={alt || name || 'Member'}
      sx={{ width: size, height: size, fontSize: Math.max(12, Math.round(size * 0.42)), ...sx }}
    >
      {fallbackText || initial}
    </Avatar>
  );
};

export default MemberAvatar;
