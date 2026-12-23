import {createSlice, type PayloadAction} from '@reduxjs/toolkit';
import type {RootState} from '../../store/store.tsx';

// ============================================================================
// Types
// ============================================================================

export type UserRole = 'admin' | 'super_admin' | 'investor';

export interface User {
	userId: number;
	username: string;
	email: string;
	role: UserRole;
}

interface AuthState {
	user: User | null;
	accessToken: string | null;
	refreshToken: string | null;
	isAuthenticated: boolean;
}

// ============================================================================
// Initial State
// ============================================================================

const initialState: AuthState = {
	user: null,
	accessToken: null,
	refreshToken: null,
	isAuthenticated: false
};

// ============================================================================
// Slice
// ============================================================================

export const authSlice = createSlice({
	name: 'auth',
	initialState,
	reducers: {
		setCredentials: (
			state,
			action: PayloadAction<{
				user: User;
				accessToken: string;
				refreshToken: string;
			}>
		) => {
			state.user = action.payload.user;
			state.accessToken = action.payload.accessToken;
			state.refreshToken = action.payload.refreshToken;
			state.isAuthenticated = true;
		},
		setTokens: (
			state,
			action: PayloadAction<{
				accessToken: string;
				refreshToken: string;
			}>
		) => {
			state.accessToken = action.payload.accessToken;
			state.refreshToken = action.payload.refreshToken;
		},
		logout: (state) => {
			state.user = null;
			state.accessToken = null;
			state.refreshToken = null;
			state.isAuthenticated = false;
		}
	}
});

export const {setCredentials, setTokens, logout} = authSlice.actions;

export default authSlice.reducer;

// ============================================================================
// Selectors
// ============================================================================

export const selectCurrentUser = (state: RootState): User | null => state.auth.user;
export const selectIsAuthenticated = (state: RootState): boolean => state.auth.isAuthenticated;
//export const selectAccessToken = (state: RootState): string | null => state.auth.accessToken;
//export const selectRefreshToken = (state: RootState): string | null => state.auth.refreshToken;

// Helper to check admin access (includes super_admin)
export const selectIsAdmin = (state: RootState): boolean => {
	const role = state.auth.user?.role;
	return role === 'admin' || role === 'super_admin';
};

// Helper to check super admin access only
export const selectIsSuperAdmin = (state: RootState): boolean => {
	return state.auth.user?.role === 'super_admin';
};