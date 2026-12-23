// src/components/ApiErrorAlert.tsx
import {type ReactElement} from 'react';
import {Alert, AlertTitle} from '@mui/material';
import type {SerializedError} from '@reduxjs/toolkit';
import type {FetchBaseQueryError} from '@reduxjs/toolkit/query';

/**
 * Standard API error response format from backend
 */
interface ApiErrorData {
	success?: false;
	error?: string; // Can be either error type OR direct message from backend
	message?: string; // Specific message when provided by backend
}

interface ApiErrorAlertProps {
	/**
	 * Error from RTK Query mutation/query
	 */
	error: FetchBaseQueryError | SerializedError | undefined;
	/**
	 * Optional custom fallback message when error format is unexpected
	 */
	fallbackMessage?: string;
}

/**
 * Type guard to check if error data matches our API error format
 */
function isApiErrorData(data: unknown): data is ApiErrorData {
	return (
		typeof data === 'object' &&
		data !== null &&
		(
			('message' in data && typeof (data as ApiErrorData).message === 'string') ||
			('error' in data && typeof (data as ApiErrorData).error === 'string')
		)
	);
}

/**
 * Reusable error alert component for displaying API errors consistently.
 *
 * Handles the standard backend error format:
 * { success: false, error: "Error Type", message: "Specific details" }
 *
 * @example
 * ```tsx
 * const [login, { error }] = useLoginMutation();
 *
 * return (
 *   <>
 *     <ApiErrorAlert error={error} />
 *     {// rest of form}
 *   </>
 * );
 * ```
 */
export default function ApiErrorAlert({
										  error,
										  fallbackMessage = 'An unexpected error occurred. Please try again.'
									  }: ApiErrorAlertProps): ReactElement | null {
	if (error === undefined) {
		return null;
	}

	// Handle FetchBaseQueryError with our standard API format
	if ('data' in error && isApiErrorData(error.data)) {
		const title = typeof error.data.message === 'string' && error.data.message.trim() !== '' ? 'Error' : 'Authentication Error';
		const detail = (error.data.message ?? error.data.error ?? fallbackMessage).trim();
		return (
			<Alert severity="error" sx={{width: '100%', mb: 2}}>
				<AlertTitle>{title}</AlertTitle>
				{detail}
			</Alert>
		);
	}

	// Handle FetchBaseQueryError with generic data payloads that still include useful message text.
	if ('data' in error && typeof error.data === 'object' && error.data !== null) {
		const raw = error.data as { message?: unknown; error?: unknown };
		const messageFromData =
			(typeof raw.message === 'string' && raw.message.trim() !== '' && raw.message) ||
			(typeof raw.error === 'string' && raw.error.trim() !== '' && raw.error) ||
			null;
		if (messageFromData !== null) {
			return (
				<Alert severity="error" sx={{width: '100%', mb: 2}}>
					<AlertTitle>Error</AlertTitle>
					{messageFromData}
				</Alert>
			);
		}
	}

	// Handle FetchBaseQueryError with status but no standard format
	if ('status' in error) {
		// Check for network errors
		if (error.status === 'FETCH_ERROR') {
			return (
				<Alert severity="error" sx={{width: '100%', mb: 2}}>
					<AlertTitle>Network Error</AlertTitle>
					Unable to connect to the server. Please check your connection.
				</Alert>
			);
		}

		// Handle other HTTP errors
		return (
			<Alert severity="error" sx={{width: '100%', mb: 2}}>
				<AlertTitle>Error</AlertTitle>
				{fallbackMessage}
			</Alert>
		);
	}

// Handle SerializedError (unexpected errors)
	if ('message' in error && typeof error.message === 'string') {
		return (
			<Alert severity="error" sx={{width: '100%', mb: 2}}>
				<AlertTitle>Error</AlertTitle>
				{error.message}
			</Alert>
		);
	}

// Fallback for completely unknown error shapes
	return (
		<Alert severity="error" sx={{width: '100%', mb: 2}}>
			<AlertTitle>Error</AlertTitle>
			{fallbackMessage}
		</Alert>
	);
}