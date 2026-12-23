import { createTheme } from '@mui/material/styles';
 
const GREY = {
    50: '#f9fafb',
    100: '#f3f4f6',
    200: '#e5e7eb',
    300: '#d1d5db',
    400: '#9ca3af',
    500: '#6b7280',
    600: '#4b5563',
    700: '#374151',
    800: '#1f2933',
    900: '#111827',
};

export const dashboardColors = {
    graphAndIconBg: '#1e4355',
    graphAndIconFg: '#fff'
};
 
// Bucket And Barrel brand theme - monochrome with a subtle cyan accent
export const theme = createTheme({
    palette: {
        mode: 'light',
 
        // Neutral / monochrome primary
        primary: {
            main: GREY[900],    // used for main headings & primary buttons
            light: GREY[700],
            dark: GREY[900],
            contrastText: '#f9fafb',
        },
 
        // Single accent color, used sparingly (CTA buttons, links, key KPI's)
        secondary: {
            main: '#06b6d4',    // muted cyan
            light: '#22c5e4',
            dark: '#0891b2',
            contrastText: '#f9fafb',
        },
 
        // Keep semantic colors but a bit muted so they don't feel "flashy"
		success: {
			main: '#16a34a',
			light: '#22c55e',
			dark: '#15803d',
			contrastText: '#f9fafb',
		},
		warning: {
			main: '#f59e0b',
			light: '#fbbf24',
			dark: '#d97706',
			contrastText: GREY[900],
		},
		error: {
			main: '#dc2626',
			light: '#f87171',
			dark: '#b91c1c',
			contrastText: '#f9fafb',
		},
		info: {
			main: '#0ea5e9',      // optional secondary accent for charts, links
			light: '#38bdf8',
			dark: '#0369a1',
			contrastText: '#f9fafb',
		},
 
        background: {
            default: '#ffffff',   // app + document body (CssBaseline)
            paper: '#ffffff',     // cards / panels
        },
 
        text: {
            primary: GREY[900],
            secondary: GREY[500],
            disabled: GREY[400],
        },
 
        divider: GREY[200],
        grey: GREY,
    },
 
    typography: {
        fontFamily: [
            '-apple-system',
            'BlinkMacSystemFont',
            '"Segoe UI"',
            'system-ui',
            'Roboto',
            '"Helvetica Neue"',
            'Arial',
            'sans-serif',
        ].join(','),
        fontSize: 14,
        h1: {
            fontSize: '2rem',
            fontWeight: 600,
            letterSpacing: '-0.03em',
        },
        h2: {
            fontSize: '1.5rem',
            fontWeight: 600,
            letterSpacing: '-0.02em',
        },
        h3: {
            fontSize: '1.25rem',
            fontWeight: 600,
        },
        body1: {
            fontSize: '0.9375rem',
            lineHeight: 1.6,
        },
        body2: {
            fontSize: '0.875rem',
            lineHeight: 1.5,
            color: GREY[500],
        },
        button: {
            textTransform: 'none',
            fontWeight: 500,
            letterSpacing: 0,
        },
    },
 
    //  shape: {
    //      borderRadius: 8, // Rounded corners
    //  },
 
    components: {
        MuiButton: {
            styleOverrides: {
                root: {
                    borderRadius: 8,
                    padding: '8px 16px',
                    fontSize: '0.9375rem',
                },
                contained: {
                    boxShadow: 'none',
                    '&:hover': {
                        boxShadow: 'none',
                    },
                },
            },
        },
        MuiCard: {
            styleOverrides: {
                root: {
                    borderRadius: 12,
                    boxShadow: '0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)',
                },
            },
        },
        MuiChip: {
            styleOverrides: {
                root: {
                    fontWeight: 500,
                },
            },
        },
        MuiTextField: {
            defaultProps: {
                variant: 'outlined',
            },
        },
        MuiTableContainer: {
            styleOverrides: {
                root: {
                    width: '100%',
                    maxWidth: '100%',
                    overflowX: 'auto',
                    WebkitOverflowScrolling: 'touch',
                },
            },
        },
        MuiTable: {
            styleOverrides: {
                root: {
                    minWidth: 560,
                },
            },
        },
        MuiTableCell: {
            styleOverrides: {
                head: {
                    whiteSpace: 'nowrap',
                },
            },
        },
    },
});
 
// Status badge colors
export const statusColors = {
    pending: {
        bg: 'warning.light',
        color: 'warning.dark',
        label: 'Pending',
    },
    active: {
        bg: 'success.light',
        color: 'success.dark',
        label: 'Active',
    },
    frozen: {
        bg: 'error.light',
        color: 'error.dark',
        label: 'Frozen',
    },
    closed: {
        bg: 'grey.300',
        color: 'grey.800',
        label: 'Closed',
    },
};
 
export const accountStatusColors = {
    open: {
        bg: 'success.light',   // still green, but not neon
        color: 'success.dark',
        label: 'Active',
    },
    frozen: {
        bg: 'grey.100',        // neutral background, red text
        color: 'error.main',
        label: 'Frozen',
    },
    closed: {
        bg: 'grey.100',
        color: 'grey.600',
        label: 'Closed',
    },
};
 