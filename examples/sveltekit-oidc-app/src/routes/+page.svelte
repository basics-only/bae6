<script lang="ts">
  type Message = { role: "user" | "assistant"; content: string };

  let messages = $state<Message[]>([]);
  let draft = $state("");
  let sending = $state(false);
  let problem = $state<string | null>(null);

  async function send(event: SubmitEvent) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || sending) return;
    const conversation = [...messages, { role: "user" as const, content }];
    sending = true;
    problem = null;
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(conversation),
      });
      if (res.status === 401) {
        window.location.assign("/login");
        return;
      }
      if (!res.ok) {
        problem =
          res.status === 403
            ? "You are not allowed to use this model."
            : res.status === 429
              ? "Too many requests. Try again shortly."
              : "The assistant is unavailable right now.";
        return;
      }
      const { reply } = (await res.json()) as { reply: string };
      messages = [...conversation, { role: "assistant", content: reply }];
      draft = "";
    } catch {
      problem = "The assistant is unavailable right now.";
    } finally {
      sending = false;
    }
  }

  async function signOut() {
    await fetch("/auth/logout", { method: "POST" });
    window.location.assign("/login");
  }
</script>

<h1>Chat</h1>
<button type="button" onclick={signOut}>Sign out</button>

<ul>
  {#each messages as m}
    <li><strong>{m.role}:</strong> {m.content}</li>
  {/each}
</ul>

{#if problem}
  <p role="alert">{problem}</p>
{/if}

<form onsubmit={send}>
  <input bind:value={draft} maxlength="4000" aria-label="Message" disabled={sending} />
  <button disabled={sending || !draft.trim()}>Send</button>
</form>
