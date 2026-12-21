import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { GoogleAuthLostError, revokeGoogle, TasksClient } from './google.js';
import { users } from './store.js';

const listId = z
  .string()
  .default('@default')
  .describe('Task list ID. Use "@default" for the account\'s default list, or an ID from list_task_lists.');
const taskId = z.string().describe('Task ID (from list_tasks)');
const dueField = z
  .string()
  .describe(
    'Scheduled date: the day the task is planned to be done / shown on the calendar ("YYYY-MM-DD" or RFC 3339). Not the deadline; use "deadline" for that.',
  );
const deadlineField = z
  .string()
  .describe('Deadline: the date by which the task must be completed, "YYYY-MM-DD". Not allowed on recurring tasks.');
const rfc3339 = z
  .string()
  .describe('RFC 3339 timestamp, e.g. 2026-12-31T00:00:00Z. Google Tasks only stores the date part of due dates.');

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: data === undefined ? 'OK' : JSON.stringify(data, null, 2) }] };
}

function wrap<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return ok(await fn(args));
    } catch (e: any) {
      const message = e instanceof GoogleAuthLostError ? e.message : String(e?.message ?? e);
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  };
}

/** Normalise a date-only string ("2026-12-31") to the RFC 3339 form the API wants. */
function normaliseDue(due?: string) {
  if (!due) return due;
  return /^\d{4}-\d{2}-\d{2}$/.test(due) ? `${due}T00:00:00.000Z` : due;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** "YYYY-MM-DD" -> the API's Deadline object ({ date: { year, month, day } }). */
function toDeadline(date: string) {
  if (!ISO_DATE.test(date)) throw new Error(`deadline must be "YYYY-MM-DD", got "${date}"`);
  const [year, month, day] = date.split('-').map(Number);
  return { date: { year, month, day } };
}

/** The API's Deadline object -> "YYYY-MM-DD" (undefined when unset). */
function fromDeadline(d: any): string | undefined {
  const date = d?.date;
  if (!date?.year) return undefined;
  const pad = (n: number) => String(n ?? 0).padStart(2, '0');
  return `${String(date.year).padStart(4, '0')}-${pad(date.month)}-${pad(date.day)}`;
}

/** Fetch every page of a list endpoint, up to `limit` items. */
async function collect(client: TasksClient, path: string, query: Record<string, any>, limit: number) {
  const items: any[] = [];
  let pageToken: string | undefined;
  do {
    const page = await client.request('GET', path, { query: { ...query, maxResults: 100, pageToken } });
    items.push(...(page?.items ?? []));
    pageToken = page?.nextPageToken;
  } while (pageToken && items.length < limit);
  return items.slice(0, limit);
}

function slimTask(t: any) {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    due: t.due,
    deadline: fromDeadline(t.deadline),
    notes: t.notes,
    parent: t.parent,
    position: t.position,
    completed: t.completed,
    updated: t.updated,
    links: t.links,
    webViewLink: t.webViewLink,
  };
}

/** Build an MCP server whose tools act on the Google Tasks account linked to `userId`. */
export function buildServer(userId: string): McpServer {
  const server = new McpServer({ name: 'google-tasks-mcp', version: '0.1.0' });
  const api = new TasksClient(userId);

  server.registerTool(
    'whoami',
    {
      title: 'Linked Google account',
      description: 'Show which Google account this MCP connection is linked to.',
      annotations: { readOnlyHint: true },
    },
    wrap(async () => ({ email: users.getCreds(userId)?.email ?? null, googleUserId: userId })),
  );

  // ---------------- task lists ----------------

  server.registerTool(
    'list_task_lists',
    {
      title: 'List task lists',
      description: "List all of the user's Google Tasks lists.",
      annotations: { readOnlyHint: true },
    },
    wrap(async () =>
      (await collect(api, '/users/@me/lists', {}, 1000)).map((l) => ({ id: l.id, title: l.title, updated: l.updated })),
    ),
  );

  server.registerTool(
    'create_task_list',
    {
      title: 'Create task list',
      description: 'Create a new task list.',
      inputSchema: { title: z.string().min(1).describe('Name of the new list') },
    },
    wrap(async ({ title }: { title: string }) => api.request('POST', '/users/@me/lists', { body: { title } })),
  );

  server.registerTool(
    'rename_task_list',
    {
      title: 'Rename task list',
      description: 'Rename an existing task list.',
      inputSchema: { taskListId: z.string(), title: z.string().min(1) },
      annotations: { idempotentHint: true },
    },
    wrap(async ({ taskListId, title }: { taskListId: string; title: string }) =>
      api.request('PATCH', `/users/@me/lists/${encodeURIComponent(taskListId)}`, { body: { title } }),
    ),
  );

  server.registerTool(
    'delete_task_list',
    {
      title: 'Delete task list',
      description: 'Permanently delete a task list and all tasks in it.',
      inputSchema: { taskListId: z.string() },
      annotations: { destructiveHint: true },
    },
    wrap(async ({ taskListId }: { taskListId: string }) =>
      api.request('DELETE', `/users/@me/lists/${encodeURIComponent(taskListId)}`),
    ),
  );

  // ---------------- tasks ----------------

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description:
        'List tasks in a task list. By default returns incomplete tasks only. Each task has "due" (scheduled date) and "deadline" (date it must be done by). Subtasks carry a "parent" field pointing at their parent task. dueMin/dueMax filter on the scheduled date only; the API has no deadline filter.',
      inputSchema: {
        taskListId: listId,
        showCompleted: z.boolean().default(false).describe('Include completed tasks'),
        showHidden: z.boolean().default(false).describe('Include hidden (cleared) completed tasks'),
        dueMin: rfc3339.optional().describe('Only tasks scheduled on/after this time (RFC 3339 or YYYY-MM-DD)'),
        dueMax: rfc3339.optional().describe('Only tasks scheduled before this time (RFC 3339 or YYYY-MM-DD)'),
        updatedMin: rfc3339.optional().describe('Only tasks updated since this time (RFC 3339)'),
        limit: z.number().int().min(1).max(1000).default(100),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async (a: any) => {
      const items = await collect(
        api,
        `/lists/${encodeURIComponent(a.taskListId)}/tasks`,
        {
          showCompleted: a.showCompleted || a.showHidden,
          showHidden: a.showHidden,
          dueMin: normaliseDue(a.dueMin),
          dueMax: normaliseDue(a.dueMax),
          updatedMin: a.updatedMin,
        },
        a.limit,
      );
      return items.map(slimTask);
    }),
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get task',
      description: 'Get one task by ID.',
      inputSchema: { taskListId: listId, taskId },
      annotations: { readOnlyHint: true },
    },
    wrap(async ({ taskListId, taskId }: any) =>
      slimTask(await api.request('GET', `/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(taskId)}`)),
    ),
  );

  server.registerTool(
    'create_task',
    {
      title: 'Create task',
      description: 'Create a task. Optionally make it a subtask (parent) or place it after a sibling (previous).',
      inputSchema: {
        taskListId: listId,
        title: z.string().min(1),
        notes: z.string().optional().describe('Description / notes for the task'),
        due: dueField.optional(),
        deadline: deadlineField.optional(),
        parent: z.string().optional().describe('Parent task ID to create this as a subtask'),
        previous: z.string().optional().describe('Sibling task ID to insert after'),
      },
    },
    wrap(async (a: any) =>
      slimTask(
        await api.request('POST', `/lists/${encodeURIComponent(a.taskListId)}/tasks`, {
          query: { parent: a.parent, previous: a.previous },
          body: {
            title: a.title,
            notes: a.notes,
            due: normaliseDue(a.due),
            ...(a.deadline ? { deadline: toDeadline(a.deadline) } : {}),
          },
        }),
      ),
    ),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update task',
      description:
        'Update fields of a task. Only the fields you pass are changed. Pass an empty string for notes, due or deadline to clear it.',
      inputSchema: {
        taskListId: listId,
        taskId,
        title: z.string().optional(),
        notes: z.string().optional(),
        due: dueField.optional().describe('Scheduled date ("YYYY-MM-DD" or RFC 3339), not the deadline; "" clears it'),
        deadline: deadlineField.optional().describe('Deadline date "YYYY-MM-DD"; "" clears it'),
        status: z.enum(['needsAction', 'completed']).optional(),
      },
      annotations: { idempotentHint: true },
    },
    wrap(async (a: any) => {
      const body: Record<string, unknown> = {};
      if (a.title !== undefined) body.title = a.title;
      if (a.notes !== undefined) body.notes = a.notes === '' ? null : a.notes;
      if (a.due !== undefined) body.due = a.due === '' ? null : normaliseDue(a.due);
      if (a.deadline) body.deadline = toDeadline(a.deadline);
      if (a.status !== undefined) {
        body.status = a.status;
        if (a.status === 'needsAction') body.completed = null;
      }
      const path = `/lists/${encodeURIComponent(a.taskListId)}/tasks/${encodeURIComponent(a.taskId)}`;

      if (a.deadline === '') {
        // PATCH ignores an empty deadline; the API only clears it through tasks.update (PUT) with
        // deadline: {}. PUT replaces the whole task, so start from the current one and apply the changes.
        const current = await api.request('GET', path);
        const merged: Record<string, unknown> = { ...current, ...body, deadline: {} };
        for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k]; // omitted = cleared in PUT
        return slimTask(await api.request('PUT', path, { body: merged }));
      }
      return slimTask(await api.request('PATCH', path, { body }));
    }),
  );

  server.registerTool(
    'complete_task',
    {
      title: 'Complete task',
      description: 'Mark a task as completed.',
      inputSchema: { taskListId: listId, taskId },
      annotations: { idempotentHint: true },
    },
    wrap(async ({ taskListId, taskId }: any) =>
      slimTask(
        await api.request('PATCH', `/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(taskId)}`, {
          body: { status: 'completed' },
        }),
      ),
    ),
  );

  server.registerTool(
    'uncomplete_task',
    {
      title: 'Reopen task',
      description: 'Mark a completed task as not completed.',
      inputSchema: { taskListId: listId, taskId },
      annotations: { idempotentHint: true },
    },
    wrap(async ({ taskListId, taskId }: any) =>
      slimTask(
        await api.request('PATCH', `/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(taskId)}`, {
          body: { status: 'needsAction', completed: null },
        }),
      ),
    ),
  );

  server.registerTool(
    'delete_task',
    {
      title: 'Delete task',
      description: 'Delete a task.',
      inputSchema: { taskListId: listId, taskId },
      annotations: { destructiveHint: true },
    },
    wrap(async ({ taskListId, taskId }: any) =>
      api.request('DELETE', `/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(taskId)}`),
    ),
  );

  server.registerTool(
    'move_task',
    {
      title: 'Move task',
      description:
        'Move a task: reorder it (previous), make it a subtask (parent), move it to the top level (omit parent), or move it to another list (destinationTaskListId).',
      inputSchema: {
        taskListId: listId,
        taskId,
        parent: z.string().optional().describe('New parent task ID; omit to move to top level'),
        previous: z.string().optional().describe('Sibling to place after; omit to move to first position'),
        destinationTaskListId: z.string().optional().describe('Move to this list instead'),
      },
    },
    wrap(async (a: any) =>
      slimTask(
        await api.request('POST', `/lists/${encodeURIComponent(a.taskListId)}/tasks/${encodeURIComponent(a.taskId)}/move`, {
          query: { parent: a.parent, previous: a.previous, destinationTasklist: a.destinationTaskListId },
        }),
      ),
    ),
  );

  server.registerTool(
    'clear_completed',
    {
      title: 'Clear completed tasks',
      description: 'Hide all completed tasks in a list (they stay retrievable with showHidden).',
      inputSchema: { taskListId: listId },
      annotations: { idempotentHint: true },
    },
    wrap(async ({ taskListId }: any) => api.request('POST', `/lists/${encodeURIComponent(taskListId)}/clear`)),
  );

  server.registerTool(
    'disconnect_google_account',
    {
      title: 'Disconnect Google account',
      description:
        'Revoke this server\'s access to the linked Google account and invalidate all MCP tokens for it. The client will need to re-authorize.',
      annotations: { destructiveHint: true },
    },
    wrap(async () => {
      await revokeGoogle(userId);
      return { disconnected: true };
    }),
  );

  return server;
}
