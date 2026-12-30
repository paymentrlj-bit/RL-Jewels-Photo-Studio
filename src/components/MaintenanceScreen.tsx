// What staff see while maintenance is on. Layout, wording and motion follow the
// design the owner approved; the only addition is the quiet admin sign-in at
// the bottom, which is how an admin gets back in to end the maintenance.

import React from 'react';
import './maintenance.css';

interface MaintenanceScreenProps {
  actionLabel: string;
  onAction: () => void;
}

export const MaintenanceScreen: React.FC<MaintenanceScreenProps> = ({ actionLabel, onAction }) => (
  <div className="rlj-maintenance">
    <main>
      <div aria-hidden="true" className="rlj-maintenance-mark" />
      <div className="rlj-maintenance-brand">RL JEWELS PHOTO STUDIO</div>
      <h1>Development under process</h1>
      <div className="rlj-maintenance-name">Bodhisatva Guruchal</div>
      <p>Photo Studio is temporarily closed for maintenance.</p>
    </main>
    <button type="button" onClick={onAction}>{actionLabel}</button>
  </div>
);
