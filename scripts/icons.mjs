import { existsSync, readFileSync, writeFileSync } from 'node:fs';
if (!existsSync(new URL('../output/sources/package/icons/git-branch.svg',import.meta.url)))
  throw new Error('Lucide SVG sources are optional. Keep using vendor/icons.json or unpack lucide-static first.');
const names = `
git-branch git-pull-request git-commit-horizontal git-compare git-merge git-pull-request-closed
git-fork git-graph github panel-left panel-left-close panel-right panel-right-close panel-right-open
book-open book-open-text book-marked book-text book-check map compass layers layers-3 blocks
layout-grid layout-dashboard network orbit route waypoints workflow list-tree list-checks
shield-check shield-alert shield-x shield history clock clock-3 activity
search command external-link expand shrink maximize maximize-2 minimize minimize-2 scan
circle-check circle-check-big check-check check circle-x circle-minus circle-dot circle-alert
circle-help info x chevron-down chevron-up chevron-right chevron-left chevrons-up-down
chevrons-down-up arrow-right arrow-up-right arrow-left arrow-down arrows-up-from-line
arrow-right-left move-right corner-down-right undo-2 redo-2 rotate-ccw refresh-cw
play pause square skip-back skip-forward step-forward step-back timer
zoom-in zoom-out minus plus ellipsis ellipsis-vertical eye eye-off list-filter filter
alert-triangle triangle-alert ban octagon-x octagon-alert lock lock-open unlock
code code-xml braces file-code file-code-2 files file-text file-diff folder folder-open
folder-git-2 folder-tree database database-zap server hard-drive laptop terminal
loader-circle loading-circle cloud-off download copy clipboard copy-check keyboard
shopping-bag shopping-cart package package-check package-open package-x package-minus box boxes
warehouse receipt receipt-text credit-card wallet banknote truck store badge-check user users
circle-user-round bell settings pencil wrench lightbulb sparkles wand-sparkles
flag tag target list list-ordered corner-up-left menu grip-vertical grip-horizontal
mouse-pointer-2 focus locate-fixed share-2 link-2 message-square quote panel-top
flask-conical test-tube-diagonal test-tubes file-check-2 file-search scroll-text
chart-no-axes-column chart-network file-lock scan-line scan-search alarm-clock
git-compare-arrows monitor-check screen-share laptop-minimal clipboard-list
combine scale file warning square-arrow-out-up-right diff split align-left
chart-no-axes-combined arrow-down-right arrow-up-down arrow-right-to-line square-arrow-right
git-pull-request-draft timer-reset ticket-percent circle-plus circle-dashed bell-ring bookmark-check
list-tree list-restart scroll-text route-off files panel-top-open panels-top-left step-forward git-compare-arrows
scan-eye git-merge git-branch-plus arrow-down-to-line panels-right-bottom file-question-mark
store shopping-basket hand-coins notepad-text package-plus panel-left-open clock-alert rows-3
equal key-round bookmark dot binary footprints move circle-play circle-pause
`.trim().split(/\s+/);
const icons={};
for (const name of new Set(names)) {
  try {
    const path = new URL('../output/sources/package/icons/'+name+'.svg', import.meta.url);
    const svg = readFileSync(path,'utf8');
    icons[name]=svg.slice(svg.indexOf('>',svg.indexOf('<svg'))+1,svg.indexOf('</svg>')).trim().replace(/\s+/g,' ');
  } catch { console.log('unavailable',name); }
}
writeFileSync(new URL('../vendor/icons.json',import.meta.url),JSON.stringify(icons));
