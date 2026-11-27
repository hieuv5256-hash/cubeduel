// d:\Project\cubeduel\src\app\page.tsx — Entry page reading optional ?room= invite query param
import { DuelArena } from "@/components/DuelArena";

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ room?: string }>;
}) {
  const params = await searchParams;
  const initialRoomCode = params?.room
    ? params.room.trim().toUpperCase()
    : undefined;

  return <DuelArena initialRoomCode={initialRoomCode} />;
}
