/// <reference types="vite/client" />

declare module '*.css'

/** версия приложения подставляется electron-vite из package.json */
declare const __APP_VERSION__: string
/** true только в dev-сборке (electron-vite define); вырезается из прода */
declare const __DEV__: boolean
