import { proxy } from "@/lib/proxy";

export const dynamic = "force-dynamic";

/** The user's own changes to a sheet's columns and summaries. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; listId: string }> }
) {
  const { id, listId } = await params;
  return proxy(
    `/agents/session-agent/${encodeURIComponent(id)}/lists/${encodeURIComponent(listId)}/structure`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: await request.text(),
    }
  );
}
