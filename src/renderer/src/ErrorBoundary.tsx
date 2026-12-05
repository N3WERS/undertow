import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

/**
 * Ловит ошибки рендера в любом экране. Без него любое исключение оставляло
 * белый экран без возможности восстановиться и без следа в app.log.
 *
 * Старая (классовая) форма — единственный способ поймать ошибки рендера
 * в React; хука `useErrorBoundary` в 19-й версии по-прежнему нет.
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    try {
      // канал лога может быть недоступен в самом раннем окружении — не падаем
      window.undertow?.log?.('renderer crash', {
        message: error.message,
        stack: error.stack?.slice(0, 2000),
        componentStack: info.componentStack?.slice(0, 2000)
      })
    } catch {
      /* логирование не должно само бросать */
    }
  }

  private restart = (): void => {
    window.location.reload()
  }

  private retry = (): void => {
    this.setState({ error: null })
  }

  render(): ReactNode {
    const error = this.state.error
    if (!error) return this.props.children
    return (
      <div className="error-screen" role="alert">
        <div className="error-card">
          <span className="error-mark" aria-hidden="true">
            !!
          </span>
          <h1>Интерфейс упал</h1>
          <p>
            Что-то сломалось при отрисовке экрана. Музыка при этом продолжает играть — звук живёт
            отдельно от интерфейса. Подробности уже записаны в лог приложения.
          </p>
          <code className="error-detail">{error.message || 'Неизвестная ошибка'}</code>
          <div className="error-actions">
            <button className="error-primary" onClick={this.restart}>
              Перезапустить интерфейс
            </button>
            <button className="error-secondary" onClick={this.retry}>
              Попробовать снова
            </button>
          </div>
        </div>
      </div>
    )
  }
}
