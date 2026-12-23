// src/features/auth/authSlice.test.ts
import { describe, expect, it } from 'vitest';
import authReducer, {
	logout,
	setCredentials,
	setTokens,
} from './authSlice';

describe('authSlice', () => {
	// Test data we'll reuse
	const mockUser = {
		userId: 1,
		username: 'testuser',
		email: 'test@example.com',
		role: 'investor' as const,
	};

	const mockCredentials = {
		user: mockUser,
		accessToken: 'access-token-123',
		refreshToken: 'refresh-token-456'
	};

	describe('initial state', () => {
		it('starts with no user authenticated', () => {
			// Arrange: nothing - we're testing the default
			// Act: call reducer with undefined state and a dummy action
			const state = authReducer(undefined, { type: 'unknown' });

			// Assert: verify the initial state
			expect(state.user).toBeNull();
			expect(state.accessToken).toBeNull();
			expect(state.refreshToken).toBeNull();
			expect(state.isAuthenticated).toBe(false);
		});
	});

	describe('setCredentials', () => {
		it('stores user and tokens after successful login', () => {
			// Arrange: start from initial state
			const initialState = {
				user: null,
				accessToken: null,
				refreshToken: null,
				isAuthenticated: false,
			};

			// Act: dispatch setCredentials
			const state = authReducer(initialState, setCredentials(mockCredentials));

			// Assert: everything is populated
			expect(state.user).toEqual(mockUser);
			expect(state.accessToken).toBe('access-token-123');
			expect(state.refreshToken).toBe('refresh-token-456');
			expect(state.isAuthenticated).toBe(true);
		});
	});

	describe('setTokens', () => {
		it('updates tokens without affecting user data', () => {
			// Arrange: start with logged-in user
			const loggedInState = {
				user: mockUser,
				accessToken: 'old-access-token',
				refreshToken: 'old-refresh-token',
				isAuthenticated: true,
			};

			// Act: refresh the token
			const state = authReducer(
				loggedInState,
				setTokens({
					accessToken: 'new-access-token',
					refreshToken: 'new-refresh-token'
				})
			);

			// Assert: tokens changed, user untouched
			expect(state.accessToken).toBe('new-access-token');
			expect(state.refreshToken).toBe('new-refresh-token');
			expect(state.user).toEqual(mockUser); // Still the same user
			expect(state.isAuthenticated).toBe(true); // Still authenticated
		});
	});

	describe('logout', () => {
		it('clears all auth data', () => {
			// Arrange: start logged in
			const loggedInState = {
				user: mockUser,
				accessToken: 'some-token',
				refreshToken: 'some-refresh',
				isAuthenticated: true,
			};

			// Act: logout
			const state = authReducer(loggedInState, logout());

			// Assert: back to initial state
			expect(state.user).toBeNull();
			expect(state.accessToken).toBeNull();
			expect(state.refreshToken).toBeNull();
			expect(state.isAuthenticated).toBe(false);
		});
	});
});
