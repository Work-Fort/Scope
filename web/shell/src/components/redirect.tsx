import { createEffect, type Component } from 'solid-js';
import { useNavigate } from '@solidjs/router';

/** Replaces the current history entry with `href` (router v2 has no `<Navigate>`). */
const Redirect: Component<{ href: string }> = (props) => {
  const navigate = useNavigate();
  createEffect(
    () => props.href,
    (href) => navigate(href, { replace: true }),
  );
  return null;
};

export default Redirect;
