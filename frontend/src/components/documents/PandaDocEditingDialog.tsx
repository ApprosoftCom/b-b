import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import {
	Box,
	Button,
	CircularProgress,
	Dialog,
	DialogContent,
	DialogTitle,
	IconButton,
	Stack,
	Typography,
} from '@mui/material';
import { Close as CloseIcon, Lock as SecureIcon, Send as SendIcon } from '@mui/icons-material';
import { Editor } from 'pandadoc-editor';

export interface PandaDocEditingDialogState {
	open: boolean;
	token: string;
	documentId: string;
	documentName: string;
}

interface PandaDocEditingDialogProps {
	state: PandaDocEditingDialogState;
	onClose: () => void;
	onComplete: () => void;
	onSendToRecipient: () => void | Promise<void>;
	isSending?: boolean;
}

const EDITOR_HEADER_OFFSET_PX = 72;

function resolveEditorDimensions(container: HTMLDivElement): { width: number; height: number } {
	const rect = container.getBoundingClientRect();
	const width = rect.width > 320 ? Math.floor(rect.width) : window.innerWidth;
	const height =
		rect.height > 320 ? Math.floor(rect.height) : Math.max(window.innerHeight - EDITOR_HEADER_OFFSET_PX, 480);
	return { width, height };
}

function isPandaDocSendEvent(eventType: string): boolean {
	const normalized = eventType.trim().toLowerCase();
	return (
		normalized.includes('document.sent') ||
		normalized.includes('document_sent') ||
		normalized.endsWith('.sent')
	);
}

export default function PandaDocEditingDialog({
	state,
	onClose,
	onComplete,
	onSendToRecipient,
	isSending = false,
}: PandaDocEditingDialogProps): ReactElement {
	const editorContainerId = useId().replace(/:/g, '');
	const editorRef = useRef<Editor | null>(null);
	const completedRef = useRef(false);
	const [containerNode, setContainerNode] = useState<HTMLDivElement | null>(null);
	const [dialogEntered, setDialogEntered] = useState(false);
	const [editorReady, setEditorReady] = useState(false);
	const [isClosingEditor, setIsClosingEditor] = useState(false);
	const [editorError, setEditorError] = useState<string | null>(null);

	const handleContainerRef = useCallback((node: HTMLDivElement | null) => {
		setContainerNode(node);
	}, []);

	useEffect(() => {
		if (!state.open) {
			setDialogEntered(false);
			setContainerNode(null);
			setEditorReady(false);
			setIsClosingEditor(false);
			setEditorError(null);
		}
	}, [state.open]);

	useEffect(() => {
		if (!state.open || state.token === '' || !dialogEntered || containerNode == null) {
			return;
		}

		completedRef.current = false;
		setEditorReady(false);
		setEditorError(null);

		let disposed = false;
		let editor: Editor | null = null;

		const initEditor = (): void => {
			if (disposed || containerNode == null) return;

			const { width: editorWidth, height: editorHeight } = resolveEditorDimensions(containerNode);

			try {
				editor = new Editor(editorContainerId, {
					width: editorWidth,
					height: editorHeight,
					fieldPlacementOnly: true,
				});
				editorRef.current = editor;
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : 'Failed to initialize PandaDoc editor';
				setEditorError(message);
				return;
			}

			editor.once('content.rendered', () => {
				if (!disposed) {
					setEditorReady(true);
				}
			});

			void editor
				.open({
					token: state.token,
					fieldPlacementOnly: true,
				})
				.catch((error: unknown) => {
					if (!disposed) {
						const message = error instanceof Error ? error.message : 'Failed to open PandaDoc editor';
						setEditorError(message);
					}
				});

			editor.on('document.loading.error', () => {
				if (!disposed) {
					setEditorError('Failed to load the PandaDoc editor for this document.');
				}
			});
		};

		// Defer until after the dialog portal and container are in the document.
		const frameId = window.requestAnimationFrame(() => {
			window.requestAnimationFrame(initEditor);
		});

		const handleMessage = (event: MessageEvent): void => {
			if (typeof event.data !== 'object' || event.data === null) return;
			const data = event.data as Record<string, unknown>;
			const eventType = data.event ?? data.type;
			if (typeof eventType !== 'string' || !isPandaDocSendEvent(eventType)) return;
			if (completedRef.current) return;
			completedRef.current = true;
			onComplete();
		};

		window.addEventListener('message', handleMessage);

		return () => {
			disposed = true;
			window.cancelAnimationFrame(frameId);
			window.removeEventListener('message', handleMessage);
			try {
				editor?.destroy();
			} catch {
				// Editor may already be destroyed when the dialog closes.
			}
			editorRef.current = null;
		};
	}, [state.open, state.token, dialogEntered, containerNode, editorContainerId, onComplete]);

	const handleClose = (): void => {
		onClose();
	};

	const handleSendClick = (): void => {
		if (!editorReady || isSending || isClosingEditor) {
			return;
		}

		void (async () => {
			setIsClosingEditor(true);
			const activeEditor = editorRef.current;
			if (activeEditor != null) {
				try {
					await activeEditor.close();
				} catch {
					// PandaDoc may already be closed.
				}
				try {
					activeEditor.destroy();
				} catch {
					// Editor may already be destroyed.
				}
				editorRef.current = null;
			}

			// Give PandaDoc time to release the editing session lock before send.
			await new Promise((resolve) => {
				window.setTimeout(resolve, 2000);
			});

			try {
				await onSendToRecipient();
			} finally {
				if (state.open) {
					setIsClosingEditor(false);
				}
			}
		})();
	};

	return (
		<Dialog
			open={state.open}
			onClose={handleClose}
			fullScreen
			keepMounted={false}
			TransitionProps={{
				onEntered: () => {
					setDialogEntered(true);
				},
			}}
			PaperProps={{
				sx: {
					bgcolor: 'background.default',
					display: 'flex',
					flexDirection: 'column',
					height: '100vh',
					maxHeight: '100vh',
				},
			}}
		>
			<DialogTitle
				sx={{
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'space-between',
					flexShrink: 0,
					py: 1.5,
					px: 2,
					borderBottom: 1,
					borderColor: 'divider',
				}}
			>
				<Stack direction="row" spacing={1} alignItems="center">
					<SecureIcon fontSize="small" color="success" />
					<Typography variant="subtitle1" fontWeight={600}>
						{state.documentName}
					</Typography>
					<Typography variant="caption" color="text.secondary">
						Review fields, then send to the recipient
					</Typography>
				</Stack>
				<Stack direction="row" spacing={1} alignItems="center">
					<Button
						variant="contained"
						color="success"
						size="small"
						startIcon={
							isSending || isClosingEditor ? (
								<CircularProgress size={16} color="inherit" />
							) : (
								<SendIcon />
							)
						}
						disabled={!editorReady || isSending || isClosingEditor || editorError != null}
						onClick={handleSendClick}
					>
						{isClosingEditor ? 'Preparing…' : isSending ? 'Sending…' : 'Send to recipient'}
					</Button>
					<IconButton onClick={handleClose} edge="end" aria-label="Close PandaDoc editor">
						<CloseIcon />
					</IconButton>
				</Stack>
			</DialogTitle>
			<DialogContent
				sx={{
					p: 0,
					position: 'relative',
					overflow: 'hidden',
					flex: 1,
					display: 'flex',
					flexDirection: 'column',
					minHeight: 0,
				}}
			>
				{!editorReady && editorError == null && (
					<Box
						sx={{
							position: 'absolute',
							inset: 0,
							display: 'flex',
							flexDirection: 'column',
							alignItems: 'center',
							justifyContent: 'center',
							gap: 2,
							zIndex: 1,
							bgcolor: 'background.default',
						}}
					>
						<CircularProgress />
						<Typography variant="body2" color="text.secondary">
							Loading PandaDoc editor...
						</Typography>
					</Box>
				)}
				{editorError != null && (
					<Box
						sx={{
							position: 'absolute',
							inset: 0,
							display: 'flex',
							alignItems: 'center',
							justifyContent: 'center',
							px: 3,
							zIndex: 1,
							bgcolor: 'background.default',
						}}
					>
						<Typography variant="body2" color="error" textAlign="center">
							{editorError}
						</Typography>
					</Box>
				)}
				<Box
					id={editorContainerId}
					ref={handleContainerRef}
					sx={{
						flex: 1,
						width: '100%',
						minHeight: 0,
						height: '100%',
						'& iframe': {
							width: '100% !important',
							height: '100% !important',
							border: 0,
							display: 'block',
						},
					}}
				/>
			</DialogContent>
		</Dialog>
	);
}
