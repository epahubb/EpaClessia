import React, { useEffect, useMemo, useState } from 'react';
import { Alert, AppBar, Avatar, Box, Button, Chip, Dialog, DialogContent, DialogTitle, Divider, Drawer, IconButton, InputAdornment, ListItemButton, ListItemIcon, ListItemText, Menu, MenuItem, Stack, TextField, Toolbar, Tooltip, Typography, useMediaQuery, useTheme } from '@mui/material';
import { ArrowDownLeft, ArrowUpRight, BadgeCheck, BookOpen, Building2, Calendar, CheckSquare, CircleHelp, FileText, Heart, LayoutDashboard, LogOut, MapPin, Menu as MenuIcon, MessageCircle, Moon, Package, Phone, PlayCircle, QrCode, Search, Settings2, ShieldCheck, Sun, Users, User, UserPlus, Wallet, X, ChartNoAxesCombined, ChevronDown } from 'lucide-react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../../contexts/AuthContext';
import { useColorMode } from '../../contexts/ThemeContext';
import { useBranding } from '../../contexts/BrandingContext';
import api from '../../services/api';
import ChangePasswordButton from '../common/ChangePasswordDialog';
import PushNotificationButton from '../common/PushNotificationButton';
import { accessibleWorkspaces, portalDefinitions, searchWorkspaceLinks, type PortalKey, type WorkspaceLink } from '../../lib/portalNavigation';
const icons: any = { dashboard: LayoutDashboard, users: Users, user: User, userPlus: UserPlus, attendance: QrCode, heart: Heart, groups: Users, book: BookOpen, calendar: Calendar, wallet: Wallet, play: PlayCircle, message: MessageCircle, phone: Phone, chart: ChartNoAxesCombined, shield: ShieldCheck, badge: BadgeCheck, settings: Settings2, map: MapPin, check: CheckSquare, file: FileText, package: Package, building: Building2, arrowIn: ArrowDownLeft, arrowOut: ArrowUpRight };
export default function WorkspaceShell({ portal, links: customLinks, banner }: {
    portal: PortalKey;
    links?: WorkspaceLink[];
    banner?: React.ReactNode;
}) {
    const definition = portalDefinitions[portal], links = customLinks || definition.links, theme = useTheme(), mobile = useMediaQuery(theme.breakpoints.down('lg')), compact = useMediaQuery('(max-width:899px)'), location = useLocation(), navigate = useNavigate();
    const { user, logout, currentContext } = useAuth(), { mode, toggleColorMode } = useColorMode(), { branding } = useBranding();
    const [open, setOpen] = useState(false), [command, setCommand] = useState(false), [help, setHelp] = useState(false), [query, setQuery] = useState(''), [anchor, setAnchor] = useState<HTMLElement | null>(null);
    const identity = useQuery({ queryKey: ['workspace-identity', user?.tenantId], queryFn: async () => (await api.get('/workspace/identity')).data, enabled: portal !== 'super-admin' && Boolean(user?.tenantId), staleTime: 60000 });
    const churchName = portal === 'super-admin' ? branding.platformName || 'Ecclesia' : identity.data?.name || currentContext?.tenantName || user?.tenant?.name || 'Your church';
    const selected = links.find(l => l.path === location.pathname), portals = accessibleWorkspaces(user?.role || ''), results = useMemo(() => searchWorkspaceLinks(links, query), [links, query]);
    const go = (path: string) => { const ministryId = new URLSearchParams(location.search).get('ministryId'); const target = portal === 'ministry' && ministryId && path.startsWith('/ministry/') && !path.includes('?') ? `${path}?ministryId=${encodeURIComponent(ministryId)}` : path; navigate(target); setOpen(false); setCommand(false); setAnchor(null); setQuery(''); };
    useEffect(() => { setOpen(false); }, [location.pathname]);
    useEffect(() => { const keys = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommand(v => !v);
    } }; window.addEventListener('keydown', keys); return () => window.removeEventListener('keydown', keys); }, []);
    useEffect(() => { document.title = `${selected?.label || definition.title} · ${churchName}`; }, [selected?.label, definition.title, churchName]);
    // On narrow screens, label each table cell with its column heading so the
    // stylesheet can render every table row as a complete record card.
    useEffect(() => {
        if (!compact) return;
        let scheduled = false;
        const labelTables = () => {
            const tables = document.querySelectorAll('table');
            tables.forEach(table => {
                if (table.closest('#finance-print-document')) return;
                const headerCells = Array.from(table.querySelectorAll('thead th'));
                if (!headerCells.length) return;
                const headers = headerCells.map(cell => (cell.textContent || '').trim());
                table.classList.add('mobile-card-table');
                table.querySelectorAll('tbody tr').forEach(row => {
                    const cells = Array.from(row.children).filter(el => el.tagName === 'TD') as HTMLTableCellElement[];
                    if (cells.length === 1 && cells[0].colSpan > 1) {
                        row.classList.add('mobile-card-empty');
                        cells.forEach(cell => cell.removeAttribute('data-label'));
                        return;
                    }
                    row.classList.remove('mobile-card-empty');
                    cells.forEach((cell, index) => {
                        const label = headers[index] || '';
                        if (label) cell.setAttribute('data-label', label);
                        else cell.removeAttribute('data-label');
                    });
                });
            });
        };
        const scheduleLabel = () => {
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(() => { scheduled = false; labelTables(); });
        };
        scheduleLabel();
        const observer = new MutationObserver(scheduleLabel);
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        return () => observer.disconnect();
    }, [compact]);
    const nav = (l: WorkspaceLink) => { const Icon = icons[l.icon] || FileText; return <ListItemButton aria-current={selected?.path === l.path ? 'page' : undefined} key={l.path} selected={selected?.path === l.path} onClick={() => go(l.path)} sx={{ borderRadius: 2, minHeight: 42, mb: .4, px: 1.5, color: '#b4c3d0', '&.Mui-selected': { bgcolor: '#203c41', color: definition.accent }, '&.Mui-selected:hover': { bgcolor: '#28474c' }, '&:hover': { bgcolor: '#1a303d' }, '&:focus-visible': { outline: '2px solid #a4f3cb', outlineOffset: 1 } }}><ListItemIcon sx={{ color: 'inherit', minWidth: 32 }}><Icon size={18}/></ListItemIcon><ListItemText primary={l.label} primaryTypographyProps={{ fontSize: 13, fontWeight: selected?.path === l.path ? 750 : 500 }}/></ListItemButton>; };
    const sidebar = <Box component="nav" aria-label={`${definition.title} navigation`} sx={{ height: '100%', display: 'flex', flexDirection: 'column', bgcolor: '#0e202c', color: '#fff', p: 2 }}><Stack direction="row" gap={1.2} alignItems="center" sx={{ p: 1, mb: 2 }}><Box sx={{ p: 1, bgcolor: definition.accent, color: '#153741', display: 'flex', borderRadius: 2 }}><Building2 size={23}/></Box><Box sx={{ minWidth: 0 }}><Typography fontWeight={800} fontSize={15} noWrap>{branding.platformName || 'Ecclesia'}</Typography><Typography fontSize={10} color="#9cb1c1" sx={{ textTransform: 'uppercase', letterSpacing: .7 }}>{definition.title}</Typography></Box>{mobile && <IconButton aria-label="Close navigation" onClick={() => setOpen(false)} sx={{ color: '#fff', ml: 'auto' }}><X size={18}/></IconButton>}</Stack>
 <Button color="inherit" onClick={() => setCommand(true)} startIcon={<Search size={16}/>} endIcon={<span style={{fontSize:10}}>⌘ / Ctrl K</span>} sx={{ color: '#d1dfe8', border: '1px solid #2c424f', justifyContent: 'space-between', mb: 2, fontSize: 11 }}>Find a page</Button>
 <Box sx={{ flex: 1, overflowY: 'auto' }}>{[...new Set(links.map(l => l.group))].map(group => <Box key={group}>{group !== 'Overview' && <Typography sx={{ px: 1.5, mt: 2, mb: .7, fontSize: 10, fontWeight: 750, color: '#7895a7', letterSpacing: 1.2, textTransform: 'uppercase' }}>{group}</Typography>}{links.filter(l => l.group === group).map(nav)}</Box>)}</Box>
 <Box sx={{ borderTop: '1px solid #2a404d', pt: 1.5, mt: 2 }}><Button color="inherit" fullWidth startIcon={<CircleHelp size={16}/>} onClick={() => setHelp(true)} sx={{ justifyContent: 'flex-start', color: '#c4d5df', fontSize: 12 }}>Workspace guide</Button><Stack direction="row" gap={.7} alignItems="center" sx={{ px: 1, mt: 1 }}><ShieldCheck size={14} color={definition.accent}/><Typography fontSize={10} color="#8da8b8">{portal === 'super-admin' ? 'Platform-wide access. Act with care.' : 'Your church. Your authorized workspace.'}</Typography></Stack></Box></Box>;
    return <Box sx={{ display: 'flex', minHeight: '100vh', bgcolor: mode === 'light' ? '#f3f6f8' : 'background.default' }}>
 <Box component="a" href="#workspace-main" sx={{ position: 'fixed', top: -100, left: 16, zIndex: 2000, bgcolor: 'background.paper', p: 1, '&:focus': { top: 8 } }}>Skip to content</Box>
 <Drawer variant={mobile ? 'temporary' : 'permanent'} open={!mobile || open} onClose={() => setOpen(false)} sx={{ width: mobile ? 0 : 252, flexShrink: 0, '& .MuiDrawer-paper': { width: 252, border: 0, borderRadius: 0 } }}>{sidebar}</Drawer>
 <Box sx={{ flex: 1, minWidth: 0 }}>{banner}<AppBar position="sticky" elevation={0} sx={{ bgcolor: 'background.paper', color: 'text.primary', borderRadius: 0, borderBottom: '1px solid', borderColor: 'divider' }}><Toolbar sx={{ gap: { xs: 0.5, sm: 1, md: 1.5 }, minHeight: '76px!important', px: { xs: 1.5, md: 3 } }}>
 {mobile && <IconButton aria-label="Open workspace navigation" onClick={() => setOpen(true)}><MenuIcon size={22}/></IconButton>}
 <Avatar variant="rounded" src={(portal === 'super-admin' ? branding.logoUrl : identity.data?.logo) || undefined} alt={`${churchName} logo`} sx={{ width: 34, height: 34, flexShrink: 0, bgcolor: '#245b47', color: '#fff' }}>{churchName[0]}</Avatar>
 <Box sx={{ minWidth: 0, flex: '1 1 0px', mr: 0.5 }}>
   <Typography noWrap fontWeight={750} fontSize={14} sx={{ maxWidth: '100%' }}>{churchName}</Typography>
   <Typography noWrap fontSize={11} color="text.secondary">{definition.title}</Typography>
 </Box>
 <Tooltip title="Find a page (Ctrl / Command K)">
   <IconButton aria-label="Find a workspace page" onClick={() => setCommand(true)} sx={{ flexShrink: 0 }}><Search size={19}/></IconButton>
 </Tooltip>
 {portals.length > 1 && (
   <Box sx={{ flexShrink: 0, display: 'flex', alignItems: 'center' }}>
     <Button aria-label="Switch workspace" onClick={e => setAnchor(e.currentTarget)} endIcon={<ChevronDown size={14}/>} sx={{ fontSize: 12, minWidth: { xs: 28, md: 64 }, px: { xs: 0.25, md: 1 }, flexShrink: 0, whiteSpace: 'nowrap', '& .MuiButton-endIcon': { ml: { xs: 0, md: 1 } } }}>
       <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>Workspaces</Box>
     </Button>
     <Menu anchorEl={anchor} open={Boolean(anchor)} onClose={() => setAnchor(null)}>
       {portals.map(key => <MenuItem key={key} selected={portal === key} onClick={() => go(portalDefinitions[key].links[0].path)}>{portalDefinitions[key].title}</MenuItem>)}
     </Menu>
   </Box>
 )}
 <Stack direction="row" spacing={0.25} alignItems="center" sx={{ flexShrink: 0 }}>
   <Tooltip title="Toggle light / dark mode">
     <IconButton aria-label="Toggle color mode" onClick={toggleColorMode} sx={{ display: { xs: 'none', sm: 'inline-flex' } }}>{mode === 'light' ? <Moon size={19}/> : <Sun size={19}/>}</IconButton>
   </Tooltip>
   <Box sx={{ display: { xs: 'none', sm: 'inline-flex' } }}><ChangePasswordButton/></Box>
   {portal !== 'super-admin' && <PushNotificationButton/>}
   <Divider orientation="vertical" flexItem sx={{ my: 2, display: { xs: 'none', sm: 'block' } }}/>
   <Tooltip title={user?.name || 'Signed in'}>
     <Avatar sx={{ display: { xs: 'none', sm: 'flex' }, width: 32, height: 32, fontSize: 13, bgcolor: '#245b47', color: '#fff' }}>{user?.name?.[0] || 'U'}</Avatar>
   </Tooltip>
   <Tooltip title="Sign out">
     <IconButton aria-label="Sign out" onClick={() => { logout(); navigate('/login'); }}><LogOut size={19}/></IconButton>
   </Tooltip>
 </Stack>
 </Toolbar></AppBar>
 <Box component="main" id="workspace-main" tabIndex={-1} sx={{ p: { xs: 2, md: 3.5 }, maxWidth: 1600, mx: 'auto', outline: 'none', '& .MuiCard-root': { borderRadius: 3 }, '& .MuiPaper-root': { borderRadius: 3 }, '& .MuiTableContainer-root': { borderRadius: 3 }, '& .MuiButton-root': { textTransform: 'none', borderRadius: 2 }, '& .MuiTab-root': { textTransform: 'none' }, '& .MuiTableCell-head': { fontSize: 11, letterSpacing: .4 } }}>
 <Stack direction="row" gap={1} alignItems="center" sx={{ mb: 2.5 }}><Typography variant="caption" color="text.secondary">{definition.title}</Typography><Typography variant="caption" color="text.secondary">/</Typography><Typography variant="caption" fontWeight={700}>{selected?.label || 'Workspace'}</Typography>{identity.isError && <Chip size="small" label="Branding unavailable" variant="outlined" onClick={() => identity.refetch()}/>}</Stack><Outlet /></Box>
 <Stack component="footer" direction="row" gap={2} justifyContent="space-between" sx={{ px: 3.5, pb: 2 }}><Typography variant="caption" color="text.secondary">{branding.platformName || 'Ecclesia'} · Connected people. Clear records.</Typography><Button size="small" onClick={() => setHelp(true)} sx={{ fontSize: 11 }}>Guide</Button></Stack></Box>
 <Dialog open={command} onClose={() => setCommand(false)} fullWidth maxWidth="sm"><DialogTitle sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>Find your next task<IconButton aria-label="Close page finder" onClick={() => setCommand(false)}><X size={18}/></IconButton></DialogTitle><DialogContent><TextField autoFocus fullWidth placeholder="Search pages, tasks or features…" label="Search workspace pages" value={query} onChange={e => setQuery(e.target.value)} slotProps={{ input: { startAdornment: <InputAdornment position="start"><Search size={18}/></InputAdornment> } }} sx={{ mt: 1, mb: 2 }}/>{results.map(l => <ListItemButton key={l.path} onClick={() => go(l.path)} sx={{ borderRadius: 2 }}><ListItemText primary={l.label} secondary={`${l.group} · ${l.description}`}/></ListItemButton>)}{!results.length && <Typography sx={{ py: 3 }} color="text.secondary">No pages match. Try “attendance”, “reports” or “members”.</Typography>}<Typography variant="caption" color="text.secondary">Searches the pages available in this workspace—not private member records.</Typography></DialogContent></Dialog>
 <Dialog open={help} onClose={() => setHelp(false)} fullWidth maxWidth="sm"><DialogTitle>{definition.title} guide<IconButton aria-label="Close workspace guide" onClick={() => setHelp(false)} sx={{ float: 'right' }}><X size={18}/></IconButton></DialogTitle><DialogContent><Typography color="text.secondary" sx={{ mb: 2 }}>{definition.subtitle}. Use the sidebar or page finder to get directly to your task.</Typography><Alert severity="info" sx={{ mb: 2 }}>Your account’s server-side permissions decide what you can access.{portal === 'super-admin' ? ' Platform administration has cross-church access; review the target church before changing records.' : ''} SMS, email and online payments need configured providers. Reports reflect recorded data, not an audit certification.</Alert>{links.map(l => <Box key={l.path} sx={{ mb: 1.5 }}><Button onClick={() => { setHelp(false); go(l.path); }} sx={{ p: 0 }}>{l.label}</Button><Typography variant="body2" color="text.secondary">{l.description}</Typography></Box>)}</DialogContent></Dialog>
 </Box>;
}
