import { notFound } from "next/navigation";
import View from "@/components/dash/View";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1 || n > 14) notFound();
  return <View view="family" familyId={n} />;
}
