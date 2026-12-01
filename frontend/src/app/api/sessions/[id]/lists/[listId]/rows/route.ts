import { proxy } from "@/lib/proxy";

export const dynamic = "force-dynamic";

/** The user's own edits to a sheet's rows: removals, changes and additions, all or none. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; listId: string }> }
) {
  const { id, listId } = await params;
  return proxy(
    `/agents/session-agent/${encodeURIComponent(id)}/lists/${encodeURIComponent(listId)}/rows`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: await request.text(),
    }
  );
}
