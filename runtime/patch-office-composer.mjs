import { readFile, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';

const PREVIOUS_TRIGGER_MARKER = 'DSH_OFFICE_SLASH_SOURCES_DISABLED_V1';
const VALUATION_TRIGGER_MARKER = 'DSH_OFFICE_VALUATION_SLASH_SOURCE_V1';
const TRIGGER_MARKER = 'DSH_OFFICE_SLASH_SOURCES_V2';
const CONVERSATION_MARKER = 'DSH_OFFICE_COMPOSER_VOICE_V1';
const valuationTriggerGuard = 'if(src.trigger===`/`&&src.name!==`property-valuation`)return()=>{};';
const triggerGuard = 'if(src.trigger===`/`&&src.name!==`property-valuation`&&src.name!==`help`)return()=>{};';

/** @param {string} source @param {string} before @param {string} after @param {string} label */
function replaceExactlyOnce(source, before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error(`Harness ${label} changed (expected one anchor, found ${count}). Review the Office composer patch.`);
  return source.replace(before, after);
}

/** @param {string} source @param {string[]} sentinels @param {string} target */
function verifyPatched(source, sentinels, target) {
  for (const sentinel of sentinels) {
    const count = source.split(sentinel).length - 1;
    if (count !== 1) throw new Error(`Harness ${target} patch is incomplete (expected one ${JSON.stringify(sentinel)}, found ${count}).`);
  }
}

/** @param {string} source @param {string[]} forbidden @param {string} target */
function verifyRemoved(source, forbidden, target) {
  for (const anchor of forbidden) {
    const count = source.split(anchor).length - 1;
    if (count !== 0) throw new Error(`Harness ${target} patch is incomplete (expected no ${JSON.stringify(anchor)}, found ${count}).`);
  }
}

const triggerSentinels = [
  TRIGGER_MARKER,
  triggerGuard,
];

const conversationSentinels = [
  CONVERSATION_MARKER,
  'const plainMessageDraft=!empty&&input?.phase===`plain`;',
  'label:t(`input.commands`),side:`top`,delayMs:500,portal:true,children:(0,react_jsx_runtime.jsx)(`button`,{type:`button`,className:InputBar_module_css_default.add,"aria-label":t(`input.commands`),disabled:!canAcceptDrop||subagent!==null,onMouseDown:keepFocus,onClick:()=>fileInputRef.current?.click()',
  '"conversation.input.voice":{kind:`single`,scope:`session`}',
  'renderSlot(`conversation.input.activity`,{locked,onActiveChange:setActivity,composerSessionId:sessionId})',
  'renderSlot(`conversation.input.voice`,{disabled:!canAcceptDrop||subagent!==null,onAttach:intakeFiles,composerSessionId:sessionId})',
];

const conversationRemoved = [
  'if(trimmed.startsWith(`/`)){this.phase=`adjudicating`;return[{type:`adjudicate`,attempt,draft}]}',
  '!draft.trimStart().startsWith(`/`)',
  '{id:`fixed.slash`',
  'commandMenuOpen',
  'const onToggleCommandMenu=',
  'onClick:onToggleCommandMenu',
];

const localeReplacements = [
  ['"placeholder.default":`发消息或创建任务, / 调用指令, @ 文件或对话`', '"placeholder.default":`发消息或创建任务，@ 文件或对话`'],
  ['"placeholder.hero":`描述你想要构建的内容, / 调用指令, @ 文件或对话`', '"placeholder.hero":`描述你想要构建的内容，@ 文件或对话`'],
  ['"input.commands":`添加文件或调用指令`', '"input.commands":`添加文件`'],
  ['"placeholder.default":`Message or run a task, / commands, @ files or sessions`', '"placeholder.default":`Message or run a task, @ files or sessions`'],
  ['"placeholder.hero":`Describe what you want to build, / commands, @ files or sessions`', '"placeholder.hero":`Describe what you want to build, @ files or sessions`'],
  ['"input.commands":`Add files or run commands`', '"input.commands":`Attach files`'],
  ['"placeholder.default":`メッセージを送信するかタスクを実行、/ コマンド、@ ファイルやセッション`', '"placeholder.default":`メッセージを送信するかタスクを実行、@ ファイルやセッション`'],
  ['"placeholder.hero":`作りたいものを説明してください。/ コマンド、@ ファイルやセッション`', '"placeholder.hero":`作りたいものを説明してください。@ ファイルやセッション`'],
  ['"input.commands":`ファイルを追加またはコマンドを実行`', '"input.commands":`ファイルを添付`'],
  ['"placeholder.default":`Envía mensajes o ejecuta una tarea, / comandos, @ archivos o sesiones`', '"placeholder.default":`Envía mensajes o ejecuta una tarea, @ archivos o sesiones`'],
  ['"placeholder.hero":`Describe lo que quieres construir, / comandos, @ archivos o sesiones`', '"placeholder.hero":`Describe lo que quieres construir, @ archivos o sesiones`'],
  ['"input.commands":`Agregar archivos o ejecutar comandos`', '"input.commands":`Adjuntar archivos`'],
  ['"placeholder.default":`Envoyez un message ou exécutez une tâche, des commandes /, des fichiers @ ou des sessions`', '"placeholder.default":`Envoyez un message ou exécutez une tâche, @ fichiers ou sessions`'],
  ['"placeholder.hero":`Décrivez ce que vous souhaitez construire, / commandes, @ fichiers ou sessions`', '"placeholder.hero":`Décrivez ce que vous souhaitez construire, @ fichiers ou sessions`'],
  ['"input.commands":`Ajouter des fichiers ou exécuter des commandes`', '"input.commands":`Joindre des fichiers`'],
  ['"placeholder.default":`Senden Sie eine Nachricht oder führen Sie eine Aufgabe, /-Befehle, @-Dateien oder Sitzungen aus`', '"placeholder.default":`Senden Sie eine Nachricht oder führen Sie eine Aufgabe aus, @ Dateien oder Sitzungen`'],
  ['"placeholder.hero":`Beschreiben Sie, was Sie erstellen möchten: /-Befehle, @-Dateien oder Sitzungen`', '"placeholder.hero":`Beschreiben Sie, was Sie erstellen möchten: @ Dateien oder Sitzungen`'],
  ['"input.commands":`Fügen Sie Dateien hinzu oder führen Sie Befehle aus`', '"input.commands":`Dateien anhängen`'],
  ['"placeholder.default":`Отправьте сообщение или запустите задачу, /команды, @файлы или сеансы`', '"placeholder.default":`Отправьте сообщение или запустите задачу, @файлы или сеансы`'],
  ['"placeholder.hero":`Опишите, что вы хотите построить: /команды, @файлы или сеансы.`', '"placeholder.hero":`Опишите, что вы хотите построить: @файлы или сеансы.`'],
  ['"input.commands":`Добавляйте файлы или запускайте команды`', '"input.commands":`Прикрепить файлы`'],
  ['"placeholder.default":`Envie mensagens ou execute uma tarefa, / comandos, @ arquivos ou sessões`', '"placeholder.default":`Envie mensagens ou execute uma tarefa, @ arquivos ou sessões`'],
  ['"placeholder.hero":`Descreva o que você deseja construir, / comandos, @ arquivos ou sessões`', '"placeholder.hero":`Descreva o que você deseja construir, @ arquivos ou sessões`'],
  ['"input.commands":`Adicione arquivos ou execute comandos`', '"input.commands":`Anexar arquivos`'],
];

/**
 * Show Office skills in the native slash menu and expose a session-scoped
 * voice control immediately before the send control.
 *
 * @param {string | URL} triggerPath
 * @param {string | URL} conversationPath
 */
export async function patchOfficeComposer(
  triggerPath = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-input-trigger/client')),
  conversationPath = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-conversation/client')),
) {
  const [triggerOriginal, conversationOriginal] = await Promise.all([
    readFile(triggerPath, 'utf8'),
    readFile(conversationPath, 'utf8'),
  ]);

  let trigger = triggerOriginal;
  if (!trigger.includes(TRIGGER_MARKER)) {
    let anchor = 'registerSource(src){const{live}=this;';
    if (trigger.includes(VALUATION_TRIGGER_MARKER)) {
      anchor = `registerSource(src){const ${VALUATION_TRIGGER_MARKER}=true;${valuationTriggerGuard}const{live}=this;`;
    } else if (trigger.includes(PREVIOUS_TRIGGER_MARKER)) {
      anchor = `registerSource(src){const ${PREVIOUS_TRIGGER_MARKER}=true;if(src.trigger===\`/\`)return()=>{};const{live}=this;`;
    }
    trigger = replaceExactlyOnce(
      trigger,
      anchor,
      `registerSource(src){const ${TRIGGER_MARKER}=true;${triggerGuard}const{live}=this;`,
      'input-trigger source registration',
    );
  }
  verifyPatched(trigger, triggerSentinels, 'input-trigger');

  let conversation = conversationOriginal;
  if (conversation.includes(CONVERSATION_MARKER)) {
    if (!conversation.includes('renderSlot(`conversation.input.activity`,{locked,onActiveChange:setActivity,composerSessionId:sessionId})')) {
      conversation = replaceExactlyOnce(
        conversation,
        'renderSlot(`conversation.input.activity`,{locked,onActiveChange:setActivity})',
        'renderSlot(`conversation.input.activity`,{locked,onActiveChange:setActivity,composerSessionId:sessionId})',
        'live voice activity identity',
      );
    }
    verifyPatched(conversation, conversationSentinels, 'conversation');
  }
  else {
    conversation = replaceExactlyOnce(
      conversation,
      'const InputBar=(0,react.memo)(function InputBar(',
      `const ${CONVERSATION_MARKER}=true;const InputBar=(0,react.memo)(function InputBar(`,
      'composer marker',
    );
    conversation = replaceExactlyOnce(
      conversation,
      'if(trimmed.startsWith(`/`)){this.phase=`adjudicating`;return[{type:`adjudicate`,attempt,draft}]}return this.send(attempt)',
      'return this.send(attempt)',
      'slash adjudication',
    );
    conversation = replaceExactlyOnce(
      conversation,
      'const plainMessageDraft=!empty&&input?.phase===`plain`&&!draft.trimStart().startsWith(`/`);',
      'const plainMessageDraft=!empty&&input?.phase===`plain`;',
      'plain slash message classification',
    );
    conversation = replaceExactlyOnce(
      conversation,
      '{id:`fixed.slash`,label:()=>t(`shortcut.slash`),keys:[`/`],bindings:[{code:`Slash`,modifiers:[]}],group:`input`},',
      '',
      'slash shortcut',
    );
    conversation = replaceExactlyOnce(
      conversation,
      'const commandMenuOpen=useMenuLauncher(source=>source===`command`);',
      '',
      'composer command-menu state',
    );
    conversation = replaceExactlyOnce(
      conversation,
      'const canSteerQueue=!locked&&!machineBusy&&!commandMenuOpen&&empty&&running&&steeringAvailable&&input.queue.length>0;',
      'const canSteerQueue=!locked&&!machineBusy&&empty&&running&&steeringAvailable&&input.queue.length>0;',
      'composer steer-queue availability',
    );
    conversation = replaceExactlyOnce(
      conversation,
      'const onToggleCommandMenu=()=>{if(keyboard===void 0)return;if(editor!==null)focusDraftEditor(editor,revealSelection);toggleCommandMenu?.(keyboard.caretSpan())};',
      '',
      'composer command-menu toggle',
    );
    const primitives = conversation.includes('_deepseek_ai_dsh_client_ui_primitives_client.Tooltip')
      ? '_deepseek_ai_dsh_client_ui_primitives_client'
      : '_deepseek_ai_dsh_client_ui_primitives';
    conversation = replaceExactlyOnce(
      conversation,
      `(0,react_jsx_runtime.jsx)(${primitives}.Tooltip,{label:t(\`input.commands\`),side:\`top\`,delayMs:500,portal:true,children:(0,react_jsx_runtime.jsx)(\`button\`,{type:\`button\`,className:InputBar_module_css_default.add,"aria-label":t(\`input.commands\`),"aria-haspopup":\`listbox\`,"aria-expanded":commandMenuOpen,disabled:locked||toggleCommandMenu===void 0,onMouseDown:keepFocus,onClick:onToggleCommandMenu,children:(0,react_jsx_runtime.jsx)(${primitives}.IconPlusOutlineMedium,{size:14})})})`,
      `(0,react_jsx_runtime.jsx)(${primitives}.Tooltip,{label:t(\`input.commands\`),side:\`top\`,delayMs:500,portal:true,children:(0,react_jsx_runtime.jsx)(\`button\`,{type:\`button\`,className:InputBar_module_css_default.add,"aria-label":t(\`input.commands\`),disabled:!canAcceptDrop||subagent!==null,onMouseDown:keepFocus,onClick:()=>fileInputRef.current?.click(),children:(0,react_jsx_runtime.jsx)(${primitives}.IconPlusOutlineMedium,{size:14})})})`,
      'composer add button',
    );
    conversation = replaceExactlyOnce(
      conversation,
      '"conversation.input.attachments":{kind:`single`,scope:`session-maybe`},',
      '"conversation.input.attachments":{kind:`single`,scope:`session-maybe`},"conversation.input.voice":{kind:`single`,scope:`session`},',
      'voice slot declaration',
    );
    conversation = replaceExactlyOnce(
      conversation,
      'children:renderSlot(`conversation.input.activity`,{locked,onActiveChange:setActivity})}),interruptible',
      'children:renderSlot(`conversation.input.activity`,{locked,onActiveChange:setActivity,composerSessionId:sessionId})}),input===void 0||sessionId===void 0?null:renderSlot(`conversation.input.voice`,{disabled:!canAcceptDrop||subagent!==null,onAttach:intakeFiles,composerSessionId:sessionId}),interruptible',
      'voice control placement',
    );
    for (const [before, after] of localeReplacements) {
      conversation = replaceExactlyOnce(conversation, before, after, `composer locale ${before}`);
    }
    verifyPatched(conversation, conversationSentinels, 'conversation');
  }
  verifyPatched(conversation, localeReplacements.map(([, after]) => after), 'conversation locales');
  verifyRemoved(conversation, [...conversationRemoved, ...localeReplacements.map(([before]) => before)], 'conversation');

  new Script(trigger, { filename: String(triggerPath) });
  new Script(conversation, { filename: String(conversationPath) });
  await Promise.all([
    trigger === triggerOriginal ? undefined : writeFile(triggerPath, trigger),
    conversation === conversationOriginal ? undefined : writeFile(conversationPath, conversation),
  ]);
}
