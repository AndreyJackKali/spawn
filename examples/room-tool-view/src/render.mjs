// One stage's tool work as accessible HTML. No dependencies and no state of its own:
// give it a view from `roomToolView` and handle clicks on `button[data-action]`.
const escape = (text) => String(text).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const list = (items, one) => items.length === 0 ? '' : one(items);

/** `id` must be unique on the page. `title` is the stage in the room's own words. */
export function renderRoomToolView(view, { id, title, level = 2 }) {
  const h = (extra, text, attrs = '') => `<h${level + extra}${attrs}>${escape(text)}</h${level + extra}>`;
  const rows = (items) => items.map((item) => `<div><dt>${escape(item.label)}</dt><dd>${escape(item.value)}</dd></div>`).join('');
  return `<section class="tool-view" data-state="${escape(view.state)}" aria-labelledby="${id}-title">
${h(0, title, ` id="${id}-title"`)}
${view.synthetic ? '<p class="fixture">Example data. No tool was called.</p>' : ''}
<div class="status" role="${view.announce === 'assertive' ? 'alert' : 'status'}"><p class="status-title">${escape(view.title)}</p><p>${escape(view.message)}</p></div>
${list(view.progress, (items) => `<ul class="progress" aria-label="Progress">${items.map((item) => `<li data-tone="${escape(item.tone)}"><span>${escape(item.label)}</span> <strong>${escape(item.value)}</strong></li>`).join('')}</ul>`)}
${list(view.plan, (items) => `${h(1, 'What will happen')}<dl>${rows(items)}</dl>`.replace('What will happen', view.progress.length > 0 ? 'What was asked for' : 'What will happen'))}
${list(view.money, (items) => `${h(1, 'Money')}<dl>${rows(items)}</dl>`)}
${view.permission === null ? '' : `<p class="permission">${escape(view.permission)}</p>`}
${view.result === null ? '' : `${h(1, 'What came back')}${list(view.result.gaps, (items) => `<ul class="gaps" aria-label="Known gaps">${items.map((gap) => `<li>${escape(gap)}</li>`).join('')}</ul>`)}
<p class="hint" id="${id}-source">Written by the provider. Check it before you use it.</p><blockquote tabindex="0" aria-describedby="${id}-source">${view.result.empty ? 'Nothing was found.' : escape(view.result.text)}${view.result.cut ? ' … (cut short)' : ''}</blockquote>
${list(view.result.files, (items) => `<ul class="files" aria-label="Files">${items.map((file) => `<li><span>${escape(file.name)}</span> <span>${escape(file.note)}</span></li>`).join('')}</ul>`)}`}
${list(view.actions, (items) => `<div class="actions">${items.map((action, index) => {
    const why = `${id}-why-${index}`;
    // Not `disabled`: the reason must be reachable by keyboard and screen reader.
    return `<div><button type="button" data-action="${escape(action.id)}"${index === 0 && action.id !== 'stop' && action.id !== 'withdraw' ? ' class="first"' : ''}${action.enabled ? '' : ` aria-disabled="true" aria-describedby="${why}"`}>${escape(action.label)}</button>${action.why === null ? '' : `<p class="why" id="${why}">${escape(action.why)}</p>`}</div>`;
  }).join('')}</div>`)}
${view.by === null ? '' : `<p class="by">By ${escape(view.by)}</p>`}
${list(view.details, (items) => `<details><summary>Record details</summary><dl>${rows(items)}</dl></details>`)}
</section>`.replace(/\n+/g, '\n');
}

/** Clicks on switched-off buttons do nothing. The host still checks every action it gets. */
export function onRoomToolAction(root, view, handle) {
  root.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    const action = button === null ? undefined : view.actions.find((item) => item.id === button.dataset.action);
    if (action?.enabled) handle(action.id, action.about);
  });
}
