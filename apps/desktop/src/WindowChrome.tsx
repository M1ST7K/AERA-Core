import { getCurrentWindow } from '@tauri-apps/api/window'

const desktopWindow = '__TAURI_INTERNALS__' in window ? getCurrentWindow() : null

export function WindowChrome() {
  if (!desktopWindow) return null

  return (
    <header className="window-chrome">
      <div
        className="window-chrome__drag"
        data-tauri-drag-region
        onDoubleClick={() => void desktopWindow.toggleMaximize()}
      >
        <span className="window-chrome__brand-mark" data-tauri-drag-region aria-hidden="true">
          <i className="window-chrome__diamond window-chrome__diamond--a" />
          <i className="window-chrome__diamond window-chrome__diamond--b" />
        </span>
        <span className="window-chrome__name" data-tauri-drag-region>
          AERA
        </span>
      </div>
      <div className="window-chrome__actions">
        <button
          type="button"
          className="window-chrome__button"
          aria-label="Свернуть"
          title="Свернуть"
          onClick={() => void desktopWindow.minimize()}
        >
          <span aria-hidden="true">−</span>
        </button>
        <button
          type="button"
          className="window-chrome__button"
          aria-label="Развернуть или восстановить"
          title="Развернуть или восстановить"
          onClick={() => void desktopWindow.toggleMaximize()}
        >
          <span className="window-chrome__maximize" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="window-chrome__button window-chrome__button--close"
          aria-label="Закрыть"
          title="Закрыть"
          onClick={() => void desktopWindow.close()}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
    </header>
  )
}
