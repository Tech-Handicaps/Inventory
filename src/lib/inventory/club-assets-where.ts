import type { Prisma } from "@prisma/client";

/**
 * Units that belong to a club's history: those assigned to it now, plus units written off
 * from it. Write-off clears `clubId`, so the certificate is what remembers the club.
 */
export function clubAssetsWhere(clubId: string, clubName: string | null): Prisma.AssetWhereInput {
  if (!clubName) return { clubId };
  return {
    OR: [
      { clubId },
      {
        clubId: null,
        status: { code: "written_off" },
        writeOffCertificates: { some: { clubName: { equals: clubName, mode: "insensitive" } } },
      },
    ],
  };
}
