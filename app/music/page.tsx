import type { Metadata } from "next";
import { MusicSection } from "@/components/sections/music-section";
import { PageIntro } from "@/components/page-intro";
import { createMetadata } from "@/lib/metadata";
import { currentInstant } from "@/lib/artist-events";
import { getArtistConnectData } from "@/lib/artist-connect";
import styles from "./music.module.css";

const title = "Music by KRiX | Studio KRiX";
const description =
  "KRiX electronic music releases, Sydney DJ appearances, Resident Advisor event listings and official listening links.";

const baseMetadata = createMetadata({
  title,
  description,
  path: "/music",
  image: {
    url: "/images/music/drift-glass-cover.webp",
    width: 1800,
    height: 1800,
    alt: "Drift Glass by KRiX cover artwork",
  },
});

export const revalidate = 900;

export const metadata: Metadata = {
  ...baseMetadata,
  title: {
    absolute: title,
  },
};

export default async function MusicPage() {
  const synced = await getArtistConnectData();
  return (
    <div className={styles.page}>
      <div className={styles.glow} aria-hidden="true" />
      <PageIntro
        description="Electronic music shaped by atmosphere, rhythm and emotion."
        index="KRiX / Studio KRiX"
        title="Music by KRiX"
      />
      <MusicSection nowIso={currentInstant().toISOString()} synced={synced} />
    </div>
  );
}
