export type ExpertGenderPresentation = 'male' | 'female' | 'unspecified';

export interface DefaultExpertAvatar {
  source: 'default';
  revision: string;
  text: string;
  backgroundColor: string;
  foregroundColor: string;
  genderPresentation: 'unspecified';
}

interface AvatarColors {
  readonly backgroundColor: string;
  readonly foregroundColor: string;
}

const FALLBACK_TEXT = '●';
const FIRST_LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
const FNV_64_OFFSET = 0xcbf29ce484222325n;
const FNV_64_PRIME = 0x100000001b3n;
const UINT_64_MASK = 0xffffffffffffffffn;

const AVATAR_COLORS: readonly AvatarColors[] = [
  { backgroundColor: '#E3F2FD', foregroundColor: '#0D47A1' },
  { backgroundColor: '#E8F5E9', foregroundColor: '#1B5E20' },
  { backgroundColor: '#FFF3E0', foregroundColor: '#6D4C41' },
  { backgroundColor: '#F3E5F5', foregroundColor: '#4A148C' },
  { backgroundColor: '#FCE4EC', foregroundColor: '#880E4F' },
  { backgroundColor: '#E0F7FA', foregroundColor: '#006064' },
  { backgroundColor: '#F9FBE7', foregroundColor: '#33691E' },
  { backgroundColor: '#FFF8E1', foregroundColor: '#5D4037' },
  { backgroundColor: '#EDE7F6', foregroundColor: '#311B92' },
  { backgroundColor: '#E0F2F1', foregroundColor: '#004D40' },
  { backgroundColor: '#FFEBEE', foregroundColor: '#B71C1C' },
  { backgroundColor: '#E8EAF6', foregroundColor: '#1A237E' },
];

/** Deterministic FNV-1a over the two bytes of each UTF-16 code unit. */
function stableHash(value: string): bigint {
  let hash = FNV_64_OFFSET;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    hash = ((hash ^ BigInt(codeUnit & 0xff)) * FNV_64_PRIME) & UINT_64_MASK;
    hash = ((hash ^ BigInt(codeUnit >>> 8)) * FNV_64_PRIME) & UINT_64_MASK;
  }
  return hash;
}

export function defaultExpertAvatar(name: string, displayName: string): DefaultExpertAvatar {
  const firstCharacter = FIRST_LETTER_OR_NUMBER.exec(displayName)?.[0];
  const nameHash = stableHash(name);
  const colors = AVATAR_COLORS[Number(nameHash % BigInt(AVATAR_COLORS.length))]!;
  // JSON's array encoding makes the two inputs unambiguous without relying on a separator in either value.
  const revisionHash = stableHash(JSON.stringify([name, displayName])).toString(16).padStart(16, '0');

  return {
    source: 'default',
    revision: `default-1-${revisionHash}`,
    text: firstCharacter?.toUpperCase() ?? FALLBACK_TEXT,
    backgroundColor: colors.backgroundColor,
    foregroundColor: colors.foregroundColor,
    genderPresentation: 'unspecified',
  };
}
