import { useLocation, useNavigate, useParams } from '@solidjs/router';
import { closeNotificationPanel, markNotificationRead, type ShellNotification } from '../stores/notifications';
import { openNotificationTarget } from './deep-link';

/** Returns a function that marks a notification read and opens what it is about. */
export function useOpenNotification(): (n: ShellNotification) => void {
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams<{ fort: string }>();
  return (n) => {
    if (n.id) markNotificationRead(n.id);
    closeNotificationPanel();
    openNotificationTarget(n, params.fort, location.pathname, navigate, location.search);
  };
}
