import { z } from 'zod';
import { hasScope } from './providers.js';
import type { Provider } from './types.js';

const id = z.string().min(1).max(256).regex(/^[a-zA-Z0-9_!.=:@,-]+$/);
const query = z.string().max(500);
const page = { cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(50).default(20) };
interface ToolArguments {
  id: string;
  query: string;
  limit: number;
  cursor?: string;
  start: string;
  end: string;
  range: string;
  filename: string;
  format: keyof typeof exportTypes;
  siteId: string;
}
export interface ToolSpec { name: string; description: string; provider: Provider; scope: string; schema: z.ZodObject; path: (a: ToolArguments) => string; binary?: boolean; }
const tool = (name: string, description: string, provider: Provider, scope: string, schema: z.ZodObject, path: ToolSpec['path'], binary = false): ToolSpec => ({ name, description, provider, scope, schema, path, binary });
const qs = (path: string, values: Record<string, string | number | undefined>) => `${path}?${new URLSearchParams(Object.entries(values).filter(([, v]) => v !== undefined).map(([k,v]) => [k,String(v)]))}`;
const g = 'https://www.googleapis.com/auth/';
// Each tool owns a fixed read endpoint. Arguments never select an HTTP verb or arbitrary URL.
export const officeTools: ToolSpec[] = [
  tool('search_mail', 'Search Gmail messages. Returns IDs; use read_mail for contents.', 'google', `${g}gmail.readonly`, z.object({ query, ...page }).strict(), a => qs('https://gmail.googleapis.com/gmail/v1/users/me/messages', { q: a.query, maxResults: a.limit })),
  tool('read_mail', 'Read a Gmail message and its source headers.', 'google', `${g}gmail.readonly`, z.object({ id }).strict(), a => `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(a.id)}?format=full`),
  tool('list_events', 'List events in the primary Google calendar within an explicit time range.', 'google', `${g}calendar.events.readonly`, z.object({ start: z.iso.datetime(), end: z.iso.datetime(), ...page }).strict(), a => qs('https://www.googleapis.com/calendar/v3/calendars/primary/events', { timeMin: a.start, timeMax: a.end, maxResults: a.limit, singleEvents: 'true', orderBy: 'startTime' })),
  tool('search_files', 'Search accessible Drive files by name.', 'google', `${g}drive.readonly`, z.object({ query, ...page }).strict(), a => qs('https://www.googleapis.com/drive/v3/files', { q: `trashed=false and name contains '${String(a.query).replaceAll('\\','\\\\').replaceAll("'","\\'")}'`, pageSize: a.limit, fields: 'nextPageToken,files(id,name,mimeType,webViewLink,size,modifiedTime)' })),
  tool('read_document', 'Read the structured content of a Google Doc.', 'google', `${g}documents.readonly`, z.object({ id }).strict(), a => `https://docs.googleapis.com/v1/documents/${encodeURIComponent(a.id)}`),
  tool('read_sheet', 'Read a bounded cell range from a Google spreadsheet.', 'google', `${g}spreadsheets.readonly`, z.object({ id, range: z.string().min(1).max(150).regex(/^(?:[^!]{1,80}!)?\$?[A-Z]{1,3}\$?[1-9][0-9]{0,4}:\$?[A-Z]{1,3}\$?[1-9][0-9]{0,4}$/) }).strict(), a => `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(a.id)}/values/${encodeURIComponent(a.range)}`),
  tool('read_slides', 'Read structured content of a Google Slides presentation.', 'google', `${g}presentations.readonly`, z.object({ id }).strict(), a => `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(a.id)}`),
  tool('download_file', 'Download a Drive binary file into the private workspace. Does not modify Drive.', 'google', `${g}drive.readonly`, z.object({ id, filename: z.string().min(1).max(180) }).strict(), a => `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(a.id)}?alt=media`, true),
  tool('export_file', 'Export a Google document, spreadsheet or slides as a downloadable Office file or PDF.', 'google', `${g}drive.readonly`, z.object({ id, filename: z.string().min(1).max(180), format: z.enum(['docx','xlsx','pptx','pdf']) }).strict(), a => qs(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(a.id)}/export`, { mimeType: exportTypes[a.format as keyof typeof exportTypes] }), true),
  tool('search_mail', 'Search messages in your Outlook mailbox.', 'microsoft', 'Mail.Read', z.object({ query, ...page }).strict(), a => qs('https://graph.microsoft.com/v1.0/me/messages', { '$search': `"${String(a.query).replaceAll('"','')}"`, '$top': a.limit, '$select': 'id,subject,from,receivedDateTime,bodyPreview,webLink' })),
  tool('read_mail', 'Read an Outlook message without changing its read status.', 'microsoft', 'Mail.Read', z.object({ id }).strict(), a => `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(a.id)}?$select=id,subject,from,toRecipients,receivedDateTime,body,webLink`),
  tool('list_events', 'Read your Outlook calendar within an explicit time range.', 'microsoft', 'Calendars.Read', z.object({ start: z.iso.datetime(), end: z.iso.datetime(), ...page }).strict(), a => qs('https://graph.microsoft.com/v1.0/me/calendarView', { startDateTime: a.start, endDateTime: a.end, '$top': a.limit, '$select': 'id,subject,start,end,location,organizer,webLink' })),
  tool('search_files', 'Search your OneDrive for files.', 'microsoft', 'Files.Read', z.object({ query, ...page }).strict(), a => qs(`https://graph.microsoft.com/v1.0/me/drive/root/search(q='${encodeURIComponent(String(a.query).replaceAll("'","''"))}')`, { '$top': a.limit, '$select': 'id,name,size,file,webUrl,parentReference,lastModifiedDateTime' })),
  tool('download_file', 'Download a file from your OneDrive for local analysis. No workbook write permission is requested.', 'microsoft', 'Files.Read', z.object({ id, filename: z.string().min(1).max(180) }).strict(), a => `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(a.id)}/content`, true),
  tool('search_sites', 'Find SharePoint sites you are permitted to read.', 'microsoft', 'Sites.Read.All', z.object({ query, ...page }).strict(), a => qs('https://graph.microsoft.com/v1.0/sites', { search: a.query, '$top': a.limit })),
  tool('list_site_files', 'List files in the default document library of a SharePoint site.', 'microsoft', 'Sites.Read.All', z.object({ siteId: z.string().max(300).regex(/^[a-zA-Z0-9,.-]+$/), ...page }).strict(), a => qs(`https://graph.microsoft.com/v1.0/sites/${encodeURIComponent(a.siteId)}/drive/root/children`, { '$top': a.limit, '$select': 'id,name,size,file,webUrl,parentReference' })),
  tool('download_site_file', 'Download a SharePoint file you can read into your private workspace.', 'microsoft', 'Sites.Read.All', z.object({ siteId: z.string().max(300).regex(/^[a-zA-Z0-9,.-]+$/), id, filename: z.string().min(1).max(180) }).strict(), a => `https://graph.microsoft.com/v1.0/sites/${encodeURIComponent(a.siteId)}/drive/items/${encodeURIComponent(a.id)}/content`, true),
];
export const exportTypes = { docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', pdf: 'application/pdf' };
export const availableTools = (provider: Provider, scopes: string[]) => officeTools.filter(t => t.provider === provider && hasScope(scopes, t.scope));
export function toolInput(spec: ToolSpec, input: unknown): ToolArguments {
  // Each tool schema supplies the corresponding subset of this closed argument catalogue.
  const value = spec.schema.parse(input) as unknown as ToolArguments;
  if ('start' in value && 'end' in value && (Date.parse(value.end as string) <= Date.parse(value.start as string) || Date.parse(value.end as string) - Date.parse(value.start as string) > 366 * 86400000)) throw new Error('Choose a calendar range of at most one year');
  if ('range' in value) {
    const match = /\$?([A-Z]+)\$?([0-9]+):\$?([A-Z]+)\$?([0-9]+)$/.exec(String(value.range))!;
    const column = (s: string) => [...s].reduce((total, c) => total * 26 + c.charCodeAt(0) - 64, 0);
    const columns = column(match[3]!) - column(match[1]!) + 1; const rows = Number(match[4]) - Number(match[2]) + 1;
    if (columns <= 0 || rows <= 0 || columns * rows > 10000) throw new Error('Choose a range containing at most 10,000 cells');
  }
  return value;
}
