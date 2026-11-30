import { createContext, useCallback } from 'react';

export const NotificationContext = createContext();

/**
 * Keeps the legacy addToast API but renders nothing itself: toasts are dispatched as a window
 * "showToast" event and displayed by the single bottom-right stack of ToastProvider.
 */
export const NotificationProvider = ({ children }) => {
    const addToast = useCallback((title, message, type = 'info', duration = 4500) => {
        window.dispatchEvent(
            new CustomEvent('showToast', { detail: { title, message, type, duration } }),
        );
    }, []);

    return (
        <NotificationContext.Provider value={{ addToast }}>
            {children}
        </NotificationContext.Provider>
    );
};
