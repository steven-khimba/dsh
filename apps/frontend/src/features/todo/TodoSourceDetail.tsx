import type { TodoSourceDetail } from '../../adapters/todo-source-detail.js';
import { safeMarketingUrl } from '../../adapters/marketing-client.js';

const text = (data: Readonly<Record<string, unknown>>, key: string): string => typeof data[key] === 'string' ? data[key] : '';

export function TodoSourceDetailView({ detail, onBack, onProperty }: {
  readonly detail: TodoSourceDetail;
  readonly onBack: () => void;
  readonly onProperty: () => void;
}) {
  if (detail.type === 'marketing') {
    const campaign = detail.campaign;
    return <div className="todo-editor">
      <h3>Campaign version {campaign.version}</h3><p>{campaign.status.replaceAll('_', ' ')}</p>
      {campaign.content.headline ? <p><strong>{campaign.content.headline}</strong></p> : null}
      {campaign.content.description ? <p>{campaign.content.description}</p> : null}
      {campaign.files.length ? <ul>{campaign.files.map(file => {
        const url = safeMarketingUrl(file.downloadUrl);
        return <li key={file.id}>{file.filename}{url ? <> · <a href={url} download>Download</a></> : null}</li>;
      })}</ul> : null}
      <div className="todo-editor__actions"><button type="button" onClick={onBack}>Back to to-do</button><button type="button" onClick={onProperty}>Open property</button></div>
    </div>;
  }
  const record = detail.record;
  const title = text(record.data, 'title') || text(record.data, 'subject') || text(record.data, 'filename') || text(record.data, 'name') || record.kind;
  return <div className="todo-editor">
    <h3>{title}</h3>
    {['status', 'dueDate', 'dueAt', 'description', 'notes', 'message'].map(key => {
      const value = text(record.data, key);
      return value ? <p key={key}><strong>{key.replace(/([A-Z])/gu, ' $1').replace(/^./u, c => c.toUpperCase())}:</strong> {value.replaceAll('_', ' ')}</p> : null;
    })}
    <div className="todo-editor__actions"><button type="button" onClick={onBack}>Back to to-do</button><button type="button" onClick={onProperty}>Open property</button></div>
  </div>;
}
