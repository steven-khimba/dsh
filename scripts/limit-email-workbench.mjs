import { Script } from 'node:vm';

// dsh-email 0.25.0 bundles these views into its browser factory. Keep the
// plugin's mailbox and drafts, and omit the hosted workspace's unused views.
export function limitEmailWorkbench(source) {
  let client = source;
  function replace(before, after) {
    if (client.split(before).length !== 2) {
      throw new Error(`Expected a single dsh-email workbench anchor: ${before.slice(0, 100)}`);
    }
    client = client.replace(before, () => after);
  }

  function removeBetween(start, end) {
    const from = client.indexOf(start);
    const to = client.indexOf(end, from + start.length);
    if (from < 0 || to < 0) throw new Error(`Missing dsh-email workbench section: ${start.trim()}`);
    replace(client.slice(from, to), '');
  }

  replace(",{id:'accounts',label:dt('邮箱账号','Accounts')},{id:'rules',label:dt('收件人规则','Recipient rules')},{id:'tasks',label:dt('邮件任务','Mail tasks')}", '');
  replace(",\n h(W.Button,{icon:'settings',onClick:()=>setTab('accounts')},dt('邮箱设置','Account settings'))", '');
  replace('active,onConfigure,onDraft,onAccountChange', 'active,onDraft,onAccountChange');
  replace(' onConfigure: () => setTab("accounts"),', '');
  replace(",h(W.Button,{key:'configure',variant:'ghost',onClick:onConfigure},dt('检查账号设置','Check account settings'))", '');
  replace("dt('连接你的邮箱','Connect your mailbox')", "dt('没有可用的邮箱','No mailbox available')");
  replace("action:h(React.Fragment,null,h(W.Button,{variant:'primary',onClick:onConfigure},dt('邮箱设置','Account settings')),h(W.Button,{onClick:()=>setAccountReload(n=>n+1)},dt('重试','Retry')))},dt('添加并测试邮箱账号后，即可在这里阅读和回复邮件。','Add and test an email account to read and reply here.'))", "action:h(W.Button,{onClick:()=>setAccountReload(n=>n+1)},dt('重试','Retry'))})");
  replace('Check the selected email account. Complete its credentials or OAuth sign-in in Account settings, then test the connection.', 'The selected mailbox is unavailable. Refresh the inbox and try again.');

  const accountStatus = "\n tab === 'accounts' && (saveState";
  const mailbox = '\n h("div", { hidden: tab !== "mailbox"';
  const rules = '\nh("div", { hidden: tab !== "rules"';
  const footer = 'error ? h("div", { className: "dshe-alert error" }, error) : null,\naccounts.length > 0';
  const settingsSlot = '            ctx.slots.inject("settings.section", () => ctx.slots.register({';
  const settingsEnd = '            }, EmailSettingsSection));';

  removeBetween(accountStatus, mailbox);
  removeBetween(rules, footer);
  removeBetween(settingsSlot, settingsEnd + '\n');
  replace(settingsEnd + '\n', '');

  new Script(client, { filename: 'dsh-email-workbench.js' });
  return client;
}
